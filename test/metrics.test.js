import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openMetrics } from '../lib/metrics.js';

test('metrics disabled by default, never exposed on a public bind', async () => {
  assert.equal(await openMetrics({}, '0.0.0.0', 80), undefined);
  await assert.rejects(openMetrics({ METRICS_DB: '/tmp/unused', METRICS_PASSWORD: 'x'.repeat(32) }, '0.0.0.0', 80));
});

test('counts a close once, distinguishes SSE failure, cancellation and missing usage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db');
  const password = 'unique-test-password';
  const env = { METRICS_DB: path, METRICS_PASSWORD: password };
  const metrics = await openMetrics(env, '127.0.0.1', 8082);
  assert.equal(env.METRICS_PASSWORD, undefined);
  const start = () => {
    const res = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 200 });
    metrics.observe(res);
    res.sample.model = 'private-data';
    return res;
  };
  const stream = start();
  for (const chunk of [
    'data: {"type":"message_sta', 'rt","message":{"usage":{"input_tokens":0}}}\r\n',
    'data: {"type":"message_delta","usage":{"output_tokens":2}}\n',
    'data: {"type":"message_delta","usage":{"output_tokens":9}}\ndata: {"type":"error"}\n',
  ]) stream.sample.observeSse(Buffer.from(chunk));
  stream.emit('close');
  stream.emit('close');
  const aborted = start();
  aborted.writableFinished = false;
  aborted.emit('close');
  const headers = { host: '127.0.0.1:8082' };
  const res = {
    setHeader() {}, writeHead(status) { this.status = status; }, end(text) { this.text = text; },
  };
  const get = path => metrics.serve({ method: 'GET', headers }, res, new URL(path, 'http://localhost'));
  await get('/metrics');
  assert.equal(res.status, 401);
  headers.authorization = 'Basic ' + Buffer.from('metrics:' + password).toString('base64');
  await get('/metrics?bucket=invalid');
  assert.equal(res.status, 400);
  await get('/metrics?bucket=day');
  assert.equal(res.status, 200);
  const rows = JSON.parse(res.text).rows;
  assert.equal(rows.reduce((s, r) => s + r.errors, 0), 2);
  const measured = rows.find(r => r.measured_requests === 1);
  assert.equal(measured.input_tokens, 0);
  assert.equal(measured.output_tokens, 9);
  assert.equal(measured.model, 'other');
  assert(!readFileSync(path).includes('private-data'));
  await get('/dashboard');
  assert.equal(res.status, 404);
  headers['sec-fetch-site'] = 'cross-site';
  await get('/metrics');
  assert.equal(res.status, 403);
});

test('an unavailable dashboard does not interrupt metrics or require a proxy restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:4170';
  const password = 'temporary-test-password';
  const metrics = await openMetrics({
    METRICS_DB: join(dir, 'db'), METRICS_PASSWORD: password,
    METRICS_BOARD: 'usage', METRICS_ORIGIN: origin, METRICS_ISSUER: 'test-issuer',
  }, '127.0.0.1', 8082);
  const headers = { host: '127.0.0.1:8082' };
  const get = async path => {
    const res = {
      setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = body; },
    };
    await metrics.serve({ method: 'GET', headers }, res, new URL(path, 'http://localhost'));
    return res;
  };
  const issue = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  assert.equal((await get('/dashboard')).status, 401);
  assert.equal(issue.mock.callCount(), 0);
  headers.authorization = 'Basic ' + Buffer.from('metrics:' + password).toString('base64');
  assert.equal((await get('/dashboard')).status, 503);
  const request = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 200 });
  metrics.observe(request);
  request.emit('close');
  assert.equal(JSON.parse((await get('/metrics')).body).rows[0].requests, 1);
  issue.mock.mockImplementation(async () => Response.json({ url: origin + '/embed/usage#token=viewer' }));
  const dashboard = await get('/dashboard');
  assert.equal(dashboard.status, 200);
  assert.ok(dashboard.body.includes(origin + '/embed/usage#token=viewer'));
  assert.ok(!dashboard.body.includes('test-issuer'));
  assert.equal(issue.mock.callCount(), 2);
});

test('dashboard setup rejects invalid inputs before any network call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'viewer.env');
  const script = fileURLToPath(new URL('../examples/usage-dashboard.js', import.meta.url));
  const db = join(dir, 'usage.db');
  const env = { METRICS_DB: db, METRICS_ORIGIN: 'http://127.0.0.1:4170', ADMIN_TOKEN: 'test-only' };
  const mock = join(dir, 'offline.mjs');
  writeFileSync(mock, "globalThis.fetch = async () => { throw Error('unexpected HTTP request'); };");
  const setup = () => spawnSync(process.execPath, ['--import', mock, script, file], { env, encoding: 'utf8' });
  writeFileSync(db, '');
  assert.match(setup().stderr, /expected the proxy_usage view/i);
  assert.equal(existsSync(file), false);
  await openMetrics({ ...env, METRICS_ORIGIN: '', METRICS_PASSWORD: 'a-local-test-password' }, '127.0.0.1', 8082);
  writeFileSync(file, 'keep');
  assert.match(setup().stderr, /EEXIST/);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  rmSync(file);
  assert.match(setup().stderr, /unexpected HTTP request/);
  assert.equal(existsSync(file), false);
});

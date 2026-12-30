// Run once against a dedicated local FlashBoard instance, outside the proxy.
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';

const { METRICS_DB, METRICS_ORIGIN, ADMIN_TOKEN } = process.env;
const file = process.argv[2];
if (!file || !isAbsolute(METRICS_DB || '') || !ADMIN_TOKEN ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(METRICS_ORIGIN)) {
  throw new Error('Provide METRICS_DB, METRICS_ORIGIN, ADMIN_TOKEN and a new private output file');
}
async function create(path, body) {
  const response = await fetch(METRICS_ORIGIN + '/api/' + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(path + ' failed: HTTP ' + response.status);
  return response.json();
}

async function provision() {
  const connection = await create('connections', {
    name: 'Proxy metrics', connectionString: 'sqlite://' + pathToFileURL(METRICS_DB).pathname,
  });
  const dataset = await create('datasets', {
    name: 'Proxy usage', connectionId: connection.id, schema: 'main', table: 'proxy_usage',
    columns: ['day', 'hour', 'model', 'status', 'failed', 'latency_ms', 'input_tokens', 'output_tokens', 'measured'],
  });
  const requests = { op: 'count', as: 'requests' };
  const query = (dimensions, metrics) => ({ datasetId: dataset.id, dimensions, metrics });
  const dashboard = await create('dashboards', {
    title: 'Proxy usage · UTC',
    charts: [
      { id: 'total', type: 'metric', title: 'Retained requests', query: query([], [requests]) },
      { id: 'daily', type: 'bar', title: 'Requests by day', x: 'day', y: 'requests',
        query: query(['day'], [requests]) },
      { id: 'models', type: 'table', title: 'Latency and failures by model',
        query: query(['model'], [requests, { op: 'avg', field: 'latency_ms', as: 'mean_ms' },
          { op: 'sum', field: 'failed', as: 'errors' }]) },
      { id: 'tokens', type: 'table', title: 'Reported tokens and coverage',
        query: query(['model'], [requests, { op: 'sum', field: 'measured', as: 'measured_requests' },
          { op: 'sum', field: 'input_tokens', as: 'inputs' }, { op: 'sum', field: 'output_tokens', as: 'outputs' }]) },
    ],
  });
  const grant = await create('service-credentials', {
    name: 'Proxy viewer issuer', scopes: ['embeds:write'], connectionIds: [connection.id], expiresIn: 3600,
  });
  return [
    'METRICS_ORIGIN=' + METRICS_ORIGIN, 'METRICS_BOARD=' + dashboard.id, 'METRICS_ISSUER=' + grant.token, '',
  ].join('\n');
}

// Fail locally before creating a connection, dashboard or scoped credential.
const db = new DatabaseSync(METRICS_DB, { readOnly: true });
try {
  db.prepare('SELECT day, hour, model, status, failed, latency_ms, input_tokens, output_tokens, measured FROM proxy_usage LIMIT 0').all();
} catch {
  throw new Error('Expected the proxy_usage view in METRICS_DB. Start metrics once before setup.');
} finally {
  db.close();
}
const fd = openSync(file, 'wx', 0o600);
try {
  writeFileSync(fd, await provision());
} catch (error) {
  unlinkSync(file);
  throw error;
} finally {
  closeSync(fd);
}

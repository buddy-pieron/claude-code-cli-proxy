import { timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';

// Observe the single-line JSON events in direct mode without changing forwarded bytes.
// Deltas report cumulative usage. Discard oversized lines and never persist event content.
function streamSample() {
  let tail = '';
  const usage = {};
  const sample = {
    usage,
    observeSse(chunk) {
      const lines = (tail + chunk.toString('utf8')).split('\n');
      tail = lines.pop();
      if (tail.length > 65536) tail = '!';
      for (const line of lines) {
        if (!line.startsWith('data:') || line.length > 65536) continue;
        try {
          const event = JSON.parse(line.slice(5));
          if (event.type === 'error') sample.failed = true;
          if (event.type === 'message_start') usage.input_tokens = event.message?.usage?.input_tokens;
          if (event.type === 'message_delta') usage.output_tokens = event.usage?.output_tokens;
        } catch { /* Non-JSON keepalive or incomplete metadata. */ }
      }
    },
  };
  return sample;
}

// Only load node:sqlite when enabled. Never forward operator secrets to CLI children.
export async function openMetrics(env, host, port) {
  const { METRICS_DB: path, METRICS_PASSWORD: password, METRICS_BOARD: board,
    METRICS_ISSUER: issuer, METRICS_ORIGIN: origin } = env;
  delete env.METRICS_PASSWORD;
  delete env.METRICS_ISSUER;
  if (!path) return;
  if (host !== '127.0.0.1' || !isAbsolute(path) || !password || password.length < 16) {
    throw new Error('Metrics require HOST=127.0.0.1, absolute METRICS_DB and METRICS_PASSWORD (16+ characters)');
  }
  if ((board || issuer || origin) && (!issuer || !/^[\w-]+$/.test(board || '') ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || origin === 'http://' + host + ':' + port)) {
    throw new Error('Set METRICS_BOARD, METRICS_ISSUER and a separate loopback METRICS_ORIGIN together');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS proxy_requests (
      id INTEGER PRIMARY KEY, completed TEXT NOT NULL, model TEXT NOT NULL,
      status INTEGER NOT NULL, failed INTEGER NOT NULL, latency_ms INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER
    );
    CREATE VIEW IF NOT EXISTS proxy_usage AS
      SELECT substr(completed,1,10) AS day, substr(completed,1,13) AS hour,
        model, status, failed, latency_ms, input_tokens, output_tokens,
        (input_tokens IS NOT NULL AND output_tokens IS NOT NULL) AS measured
      FROM proxy_requests;
    CREATE TRIGGER IF NOT EXISTS proxy_trim AFTER INSERT ON proxy_requests
      BEGIN DELETE FROM proxy_requests WHERE id <= NEW.id - 50000; END;
  `);
  const insert = db.prepare('INSERT INTO proxy_requests VALUES(NULL,?,?,?,?,?,?,?)');
  const report = Object.fromEntries(['day', 'hour'].map(bucket => [bucket, db.prepare(`
    SELECT ${bucket} AS utc, model, count(*) AS requests,
      round(avg(latency_ms), 1) AS avg_latency_ms, sum(failed) AS errors,
      round(avg(failed), 4) AS error_rate, sum(measured) AS measured_requests,
      sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens
    FROM proxy_usage GROUP BY ${bucket}, model ORDER BY utc DESC, model
  `)]));
  const auth = Buffer.from('Basic ' + Buffer.from('metrics:' + password).toString('base64'));
  return {
    observe(res) {
      const started = performance.now();
      const sample = res.sample = streamSample();
      // 'close' follows successful writes and also covers client disconnects.
      res.once('close', () => {
        const status = res.writableFinished ? res.statusCode : 499;
        const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
        const model = typeof sample.model === 'string' &&
          /^(?:claude-)?(?:opus|sonnet|haiku)(?:[-.][0-9]+)*$/.test(sample.model)
          ? sample.model : sample.model ? 'other' : 'default';
        try {
          insert.run(new Date().toISOString(), model, status, Number(status >= 400 || !!sample.failed),
            Math.round(performance.now() - started), count(sample.usage?.input_tokens),
            count(sample.usage?.output_tokens));
        } catch {
          console.warn('Dropped proxy metric: database unavailable');
        }
      });
    },
    async serve(req, res, url) {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      const deny = code => { res.writeHead(code); res.end(); };
      if (req.headers.host !== host + ':' + port || req.method !== 'GET' ||
          (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) {
        return deny(403);
      }
      const supplied = Buffer.from(req.headers.authorization || '');
      if (supplied.length !== auth.length || !timingSafeEqual(auth, supplied)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Local metrics"');
        return deny(401);
      }
      if (url.pathname === '/metrics') {
        const bucket = url.searchParams.get('bucket') ?? 'hour';
        if (bucket !== 'day' && bucket !== 'hour') return deny(400);
        try {
          const rows = report[bucket].all();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ bucket, rows }));
        } catch { return deny(503); }
      }
      if (!board) return deny(404);
      try {
        const result = await fetch(origin + '/api/dashboards/' + board + '/embed', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
          headers: { Authorization: 'Bearer ' + issuer, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expiresIn: 300, allowedOrigins: [origin], permissions: {} }),
        });
        if (!result.ok) return deny(503);
        const { url: src } = await result.json();
        const frame = new URL(src);
        if (frame.origin !== origin || frame.pathname !== '/embed/' + board ||
            !/^#token=[\w.-]+$/.test(frame.hash)) return deny(503);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; frame-src " + origin + "; frame-ancestors 'none'",
        });
        res.end(`<!doctype html><title>Proxy usage</title><meta name="viewport" content="width=device-width">
          <iframe title="Proxy usage" width="100%" height="960" frameborder="0"
            src="${origin}/embed/${board}${frame.hash}"></iframe>`);
      } catch { deny(503); }
    },
  };
}

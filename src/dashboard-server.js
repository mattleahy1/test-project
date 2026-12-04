import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { fleetView } from './fleet.js';

const dashboardDir = new URL('../dashboard/', import.meta.url);
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const maxBytes = 1024 * 1024;

function parseOrigins(values) {
  const origins = values.map(value => {
    const raw = value.trim();
    if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) {
      throw new Error('DASHBOARD_TARGETS must contain HTTP or HTTPS management origins');
    }
    const url = new URL(raw);
    if (url.port === '0') throw new Error('Management origin ports must be positive');
    return url.origin;
  });
  if (!origins.length || new Set(origins).size !== origins.length) {
    throw new Error('DASHBOARD_TARGETS must contain unique management origins');
  }
  return origins;
}

async function readSnapshot(origin, fetchImpl, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(origin + '/v1/dashboard-snapshot', {
      redirect: 'manual', signal, headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return { origin, error: 'Snapshot endpoint missing. Upgrade this balancer.' };
      return { origin, error: 'Management endpoint returned HTTP ' + response.status };
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) return { origin, error: 'Snapshot exceeds the 1 MiB limit' };
      chunks.push(chunk);
    }
    try {
      return { origin, snapshot: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    } catch {
      return { origin, error: 'Invalid snapshot JSON' };
    }
  } catch {
    return { origin, error: signal.aborted ? 'Management endpoint timed out' : 'Management endpoint unreachable' };
  }
}

export function createFleetReader({ targets, fetchImpl = fetch, now = Date.now, timeoutMs = 2500 }) {
  const origins = parseOrigins(targets);
  let cached, pending, expires = 0;
  return async function read(minutes) {
    if (!cached || now() >= expires) {
      if (!pending) {
        // Use the poll start so a slow response cannot advance the shared chart horizon.
        const asOf = now();
        pending = Promise.all(origins.map(origin => readSnapshot(origin, fetchImpl, timeoutMs)))
          .then(samples => {
            cached = { samples, asOf };
            expires = now() + 2000;
          }).finally(() => { pending = null; });
      }
      await pending;
    }
    return fleetView(cached.samples, cached.asOf, minutes);
  };
}

export function createDashboardServer({ targets }) {
  const readFleet = createFleetReader({ targets });
  return http.createServer(async (req, res) => {
    const [path, query = ''] = req.url.split('?', 2);
    function send(status, body, type = 'text/plain; charset=utf-8', extra = {}) {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
        ...extra,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (!['GET', 'HEAD'].includes(req.method)) return send(405, 'Method not allowed', undefined, { allow: 'GET, HEAD' });
    try {
      if (path === '/api/fleet') {
        const ranges = new URLSearchParams(query).getAll('minutes');
        const range = ranges[0] ?? '5';
        if (ranges.length > 1 || !['5', '15', '60'].includes(range)) {
          return send(400, 'minutes must be 5, 15 or 60');
        }
        const fleet = await readFleet(Number(range));
        return send(200, JSON.stringify(fleet), 'application/json; charset=utf-8');
      }
      const asset = assets.get(path);
      if (!asset) return send(404, 'Unknown path');
      return send(200, await readFile(new URL(asset[0], dashboardDir)), asset[1]);
    } catch (error) {
      console.error('Dashboard request failed:', error.message);
      return send(500, 'Dashboard request failed');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const targets = (process.env.DASHBOARD_TARGETS ?? 'http://127.0.0.1:8081').split(',');
    const host = process.env.DASHBOARD_HOST ?? '127.0.0.1';
    const port = Number(process.env.DASHBOARD_PORT ?? 8090);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('DASHBOARD_PORT must be between 0 and 65535');
    const server = createDashboardServer({ targets });
    server.on('error', error => { console.error(error.message); process.exitCode = 1; });
    server.listen(port, host, () => {
      const address = host.includes(':') ? '[' + host + ']' : host;
      console.info('Dashboard listening on http://' + address + ':' + server.address().port);
    });
  } catch (error) {
    console.error('Dashboard startup failed:', error.message);
    process.exitCode = 1;
  }
}

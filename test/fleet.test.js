import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createDashboardServer, createFleetReader } from '../src/dashboard-server.js';
import { fleetView, stepMs } from '../src/fleet.js';

const end = 8_000_000;
const last = end - stepMs;
function sample(id, startedAtMs, buckets) {
  return {
    origin: 'http://' + id + '.local',
    snapshot: {
      instanceId: id, ready: true, strategy: 'round-robin', generation: 1,
      backends: [{
        id: 'backend', url: 'http://backend.local', active: true, healthy: true,
        healthChecked: true, inFlight: 2,
      }],
      traffic: { stepMs, sampledAtMs: end + 1234, startedAtMs, buckets },
    },
  };
}

test('fleet uses aligned traffic bins, request-weighted latency and per-replica health', () => {
  const a = sample('east', last - stepMs, [
    { t: last, count: 3, errors: 1, durationMs: 300 },
    { t: end, count: 55, errors: 2, durationMs: 200 },
  ]);
  const b = sample('west', last + 5000, [{ t: last, count: 1, errors: 0, durationMs: 500 }]);
  b.snapshot.backends[0].healthy = false;
  const { instances, fleet } = fleetView([a, b], end + 1234, 5);
  assert.equal(fleet.partial, false);
  assert.equal(fleet.series.length, 30);
  assert.deepEqual(fleet.series.at(-1), { t: last, rate: 0.4, latencyMs: 200, partial: true });
  assert.deepEqual(fleet.series.at(-2), { t: last - stepMs, rate: 0, latencyMs: null, partial: true });
  assert.equal(fleet.series.at(-3).rate, null);
  assert.deepEqual(fleet.summary, {
    requests: 4, errors: 1, rate: 0.2, latencyMs: 200, healthy: 1, checked: 2,
    total: 2, inFlight: 4, partial: true,
  });
  assert.equal(instances[1].summary.rate, 0.2);
  assert.equal(instances[1].series.at(-2).rate, null);
  assert.equal(instances[0].summary.requests, 3);
});

test('duplicates and unavailable sources leave surviving data visible without double counting', () => {
  const good = sample('east', end - 3600_000, [{ t: last, count: 10, errors: 0, durationMs: 70 }]);
  const duplicate = { ...good, origin: 'http://copy.local' };
  const offline = { origin: 'http://offline.local', error: 'Management endpoint unreachable' };
  const { fleet, instances } = fleetView([good, duplicate, offline], end, 60);
  assert.equal(fleet.summary.requests, 10);
  assert.equal(fleet.summary.rate, 10 / 3600);
  assert.equal(fleet.series[0].partial, true);
  assert.equal(fleet.partial, true);
  assert.equal(instances[0].summary.partial, false);
  assert.equal(instances[1].available, false);
  assert.match(instances[1].error, /Duplicate instance ID/);
  assert.equal(instances[1].instanceId, 'east');
  assert.equal(instances[2].series.at(-1).rate, null);
  const unknown = fleetView([offline], end, 5).fleet.summary;
  for (const metric of ['rate', 'latencyMs', 'requests', 'errors', 'checked', 'healthy', 'total', 'inFlight']) {
    assert.equal(unknown[metric], null);
  }
});

test('validates payloads and excludes buckets beyond remote retention and completion watermarks', () => {
  const laterSample = sample('east', 0, []);
  laterSample.snapshot.traffic.sampledAtMs = end + stepMs;
  const olderSample = sample('west', 0, []);
  olderSample.snapshot.traffic.sampledAtMs = end - stepMs;
  const broken = sample('incompatible', 0, [{ t: last, count: -3, errors: 0, durationMs: 0 }]);
  const { instances } = fleetView([laterSample, olderSample, broken], end, 60);
  assert.equal(instances[0].series[0].rate, null);
  assert.equal(instances[0].series[1].rate, 0);
  assert.equal(instances[1].series.at(-1).rate, null);
  assert.equal(instances[2].available, false);
  assert.match(instances[2].error, /Incompatible/);
});

test('concurrent window reads share snapshots and expire as a group', async () => {
  const targets = ['http://east.local', 'http://west.local'];
  let calls = 0, now = end;
  const read = createFleetReader({
    targets, now: () => now,
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(options.redirect, 'manual');
      assert.equal(new URL(url).pathname, '/v1/dashboard-snapshot');
      const id = new URL(url).hostname;
      return Response.json(sample(id, 0, []).snapshot);
    },
  });
  const [first, second] = await Promise.all([read(5), read(60)]);
  assert.equal(calls, 2);
  assert.equal(first.fleet.series.length, 30);
  assert.equal(second.fleet.series.length, 360);
  now += 1500;
  await read(15);
  assert.equal(calls, 2);
  now += 1000;
  await read(15);
  assert.equal(calls, 4);
});

test('polling isolates oversized, redirected, and timed out responses', async () => {
  const targets = ['http://ok.local', 'http://large.local', 'http://redirect.local', 'http://slow.local'];
  const read = createFleetReader({
    targets, now: () => end, timeoutMs: 30,
    fetchImpl: async (url, { signal, redirect }) => {
      assert.equal(redirect, 'manual');
      switch (new URL(url).hostname) {
        case 'ok.local': return Response.json(sample('ok', end - 3600_000, []).snapshot);
        case 'large.local': return new Response('x'.repeat(1024 * 1024 + 1));
        case 'redirect.local': return Response.redirect('http://elsewhere.local');
        default:
          // Mirror a socket keeping the process alive until the deadline aborts it.
          return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => resolve(Response.json({})), 1000);
            signal.addEventListener('abort', () => { clearTimeout(timeout); reject(signal.reason); }, { once: true });
          });
      }
    },
  });
  const { fleet, instances } = await read(5);
  assert.equal(fleet.partial, true);
  assert.equal(instances[0].summary.requests, 0);
  assert.match(instances[1].error, /1 MiB/);
  assert.match(instances[2].error, /HTTP 302/);
  assert.match(instances[3].error, /timed out/);
});

test('HTTP API isolates old peers, handles partial failure, and enforces method, range and asset paths', async t => {
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const old = await listen(http.createServer((_req, res) => {
    res.writeHead(404).end();
  }));
  const observedAt = Date.now();
  const completed = Math.floor(observedAt / stepMs) * stepMs - stepMs;
  const healthy = sample('east', completed, [{ t: completed, count: 2, errors: 0, durationMs: 110 }]).snapshot;
  healthy.traffic.sampledAtMs = observedAt;
  const replica = await listen(http.createServer((req, res) => {
    assert.equal(req.url, '/v1/dashboard-snapshot');
    res.end(JSON.stringify(healthy));
  }));
  const dashboard = await listen(createDashboardServer({ targets: [old, replica] }));
  const page = await fetch(dashboard);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  for (const [path, type] of [['/app.js', 'text/javascript'], ['/style.css', 'text/css']]) {
    assert.ok(html.includes('"' + path + '"'));
    const asset = await fetch(dashboard + path);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get('content-type').startsWith(type));
    assert.ok((await asset.text()).length > 0);
  }
  const response = await fetch(dashboard + '/api/fleet?minutes=15');
  assert.equal(response.status, 200);
  const { instances, fleet } = await response.json();
  assert.equal(fleet.partial, true);
  assert.equal(instances[1].available, true);
  assert.equal(fleet.summary.requests, 2);
  assert.equal(instances[1].summary.latencyMs, 55);
  assert.match(instances[0].error, /Upgrade/);
  assert.equal((await fetch(dashboard + '/api/fleet?minutes=7')).status, 400);
  assert.equal((await fetch(dashboard + '/api/fleet', { method: 'POST' })).status, 405);
  assert.equal((await fetch(dashboard + '/package.json')).status, 404);
});

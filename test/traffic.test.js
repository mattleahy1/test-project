import assert from 'node:assert/strict';
import test from 'node:test';
import { TrafficHistory } from '../src/traffic.js';
import { adminHandler } from '../src/admin.js';

test('aligns completions to ten-second intervals, sums latency, and counts server errors', () => {
  let now = 12_345;
  const history = new TrafficHistory(() => now);
  history.record(200, 4.5);
  history.record(499, 2.5);
  history.record(503, 9);
  now = 20_000;
  history.record(502, 1.25);
  now = 40_055;
  assert.deepEqual(history.snapshot(), {
    startedAtMs: 12_345, sampledAtMs: now, stepMs: 10_000,
    buckets: [
      { t: 10_000, count: 3, errors: 1, durationMs: 16 },
      { t: 20_000, count: 1, errors: 1, durationMs: 1.25 },
      { t: 40_000, count: 0, errors: 0, durationMs: 0 },
    ],
  });
});

test('retains the last 360 full intervals plus the current partial interval, even after an idle period', () => {
  let now = 0;
  const history = new TrafficHistory(() => now);
  for (let i = 0; i <= 400; i++) {
    now = i * 10_000;
    history.record(200, i);
  }
  const { buckets } = history.snapshot();
  assert.equal(buckets.length, 361);
  assert.deepEqual(buckets[0], { t: 400_000, count: 1, errors: 0, durationMs: 40 });
  assert.deepEqual(buckets.at(-1), { t: 4_000_000, count: 1, errors: 0, durationMs: 400 });

  now += 4_000_000;
  assert.deepEqual(history.snapshot().buckets, [{ t: now, count: 0, errors: 0, durationMs: 0 }]);
});

test('serves rolling history in the read-only dashboard snapshot and keeps status lightweight', () => {
  const status = { instanceId: 'east', ready: true };
  const traffic = new TrafficHistory(() => 12_300);
  const handler = adminHandler(() => status, () => traffic.snapshot());
  function request(url, method = 'GET') {
    const response = {
      writeHead(code) { this.statusCode = code; },
      end(body) { this.body = JSON.parse(body); },
    };
    handler({ method, url }, response);
    return response;
  }
  assert.deepEqual(request('/v1/status').body, status);
  assert.deepEqual(request('/v1/dashboard-snapshot').body, { ...status, traffic: traffic.snapshot() });
  assert.equal(request('/v1/dashboard-snapshot', 'POST').statusCode, 405);
});

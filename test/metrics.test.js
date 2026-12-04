import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createMetrics } from '../src/metrics.js';

function setEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
}

function attributes(items) {
  return Object.fromEntries(items.map(({ key, value }) => [key, Object.values(value)[0]]));
}

test('OTLP/HTTP exports instance identity, traffic, latency, and backend state', { timeout: 10_000 }, async (t) => {
  const received = [];
  const collector = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, type: req.headers['content-type'], body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    collector.emit('collected');
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  t.after(() => new Promise((resolve) => collector.close(resolve)));
  setEnvironment(t, {
    OTEL_SDK_DISABLED: 'false',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: '',
    OTEL_EXPORTER_OTLP_HEADERS: '',
    OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: 'none',
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'cumulative',
    OTEL_SERVICE_NAME: 'demo-balancer',
    OTEL_METRIC_EXPORT_INTERVAL: '200',
    OTEL_METRIC_EXPORT_TIMEOUT: '200',
  });
  const backend = { id: 'node-a', healthy: true, active: true, inFlight: 1 };
  const metrics = createMetrics({ instanceId: 'east-1', getBackends: () => [backend] });
  const end = metrics.startRequest('node-a');
  const unassigned = metrics.startRequest(null);
  unassigned(503);
  unassigned(503);

  const observed = (batch) => Object.fromEntries(batch.body.resourceMetrics[0].scopeMetrics[0].metrics.map((m) => [m.name, m]));
  try {
    await once(collector, 'collected', { signal: AbortSignal.timeout(5_000) });
    const first = received[0];
    assert.equal(first.path, '/v1/metrics');
    assert.match(first.type, /application\/json/);
    const resource = attributes(first.body.resourceMetrics[0].resource.attributes);
    assert.equal(resource['service.instance.id'], 'east-1');
    assert.equal(resource['service.name'], 'demo-balancer');
    const batch = observed(first);
    assert.equal(batch['lb.requests.active'].sum.dataPoints[0].asDouble, 1);
    for (const name of ['lb.backend.healthy', 'lb.backend.active', 'lb.backend.in_flight']) {
      const point = batch[name].gauge.dataPoints[0];
      assert.deepEqual(attributes(point.attributes), { 'backend.id': 'node-a' });
      assert.equal(point.asDouble, 1);
    }
  } finally {
    backend.inFlight = 0;
    end(200);
    await metrics.shutdown();
  }

  const final = observed(received.at(-1));
  const points = final['lb.requests'].sum.dataPoints;
  assert.equal(points.length, 2);
  for (const point of points) {
    assert.equal(point.asDouble, 1);
    const labels = attributes(point.attributes);
    if (Number(labels['http.response.status_code']) === 503) assert.equal(labels['backend.id'], undefined);
    else {
      assert.equal(Number(labels['http.response.status_code']), 200);
      assert.equal(labels['backend.id'], 'node-a');
    }
  }
  const latency = final['lb.request.duration'];
  assert.equal(latency.unit, 's');
  assert.equal(latency.histogram.dataPoints.length, 2);
  assert.ok(latency.histogram.dataPoints.every((point) => Number(point.count) === 1 && point.sum >= 0));
  const buckets = metrics.traffic.snapshot().buckets;
  assert.equal(buckets.reduce((sum, b) => sum + b.count, 0), 2);
  assert.equal(buckets.reduce((sum, b) => sum + b.errors, 0), 1);
  const elapsed = buckets.reduce((sum, b) => sum + b.durationMs, 0);
  const exportedElapsed = latency.histogram.dataPoints.reduce((sum, point) => sum + point.sum, 0) * 1000;
  assert.ok(Math.abs(elapsed - exportedElapsed) < 0.001);
  assert.equal(final['lb.requests.active'].sum.dataPoints[0].asDouble, 0);
  assert.equal(final['lb.backend.in_flight'].gauge.dataPoints[0].asDouble, 0);
});

test('dashboard history records completed proxy requests with the exporter disabled', async (t) => {
  setEnvironment(t, {
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
  });
  const metrics = createMetrics({ instanceId: 'local', getBackends: () => assert.fail('export disabled') });
  const end = metrics.startRequest(null);
  assert.equal(metrics.traffic.snapshot().buckets.at(-1).count, 0);
  end(503);
  end(503);
  const buckets = metrics.traffic.snapshot().buckets;
  assert.equal(buckets.reduce((sum, b) => sum + b.count, 0), 1);
  assert.equal(buckets.reduce((sum, b) => sum + b.errors, 0), 1);
  await metrics.shutdown();
});

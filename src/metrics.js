import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { TrafficHistory } from './traffic.js';

function milliseconds(name, fallback) {
  const value = process.env[name];
  if (!value) return fallback;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer no greater than 2147483647`);
  }
  return ms;
}

function createExporterInstruments(instanceId, getBackends) {
  const exporter = process.env.OTEL_METRICS_EXPORTER?.trim();
  const endpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (process.env.OTEL_SDK_DISABLED?.toLowerCase() === 'true' || exporter === 'none') return null;
  if (exporter && exporter !== 'otlp') throw new Error('OTEL_METRICS_EXPORTER must be otlp or none');
  if (!exporter && !endpoint) return null;
  const protocol = process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL || process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (protocol && protocol !== 'http/json') throw new Error('The supported OTLP metrics protocol is http/json');

  const exportIntervalMillis = milliseconds('OTEL_METRIC_EXPORT_INTERVAL', 60_000);
  const exportTimeoutMillis = milliseconds('OTEL_METRIC_EXPORT_TIMEOUT', Math.min(exportIntervalMillis, 30_000));
  const reader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(),
    exportIntervalMillis,
    exportTimeoutMillis,
  });
  const provider = new MeterProvider({
    resource: defaultResource().merge(resourceFromAttributes({
      'service.name': process.env.OTEL_SERVICE_NAME || 'fleet-http-balancer',
      'service.instance.id': instanceId,
    })),
    readers: [reader],
  });
  const meter = provider.getMeter('fleet-http-balancer');
  const requests = meter.createCounter('lb.requests', { description: 'Completed proxy requests', unit: '{request}' });
  const duration = meter.createHistogram('lb.request.duration', {
    description: 'Elapsed time handling a proxy request',
    unit: 's',
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] },
  });
  const activeRequests = meter.createUpDownCounter('lb.requests.active', {
    description: 'Proxy requests currently in progress',
    unit: '{request}',
  });
  const healthy = meter.createObservableGauge('lb.backend.healthy', { description: 'Backend passes health checks (0 or 1)' });
  const active = meter.createObservableGauge('lb.backend.active', { description: 'Backend participates in routing (0 or 1)' });
  const inFlight = meter.createObservableGauge('lb.backend.in_flight', { description: 'Requests assigned to this backend', unit: '{request}' });
  meter.addBatchObservableCallback((result) => {
    for (const backend of getBackends()) {
      const attributes = { 'backend.id': backend.id };
      result.observe(healthy, Number(backend.healthy), attributes);
      result.observe(active, Number(backend.active), attributes);
      result.observe(inFlight, backend.inFlight, attributes);
    }
  }, [healthy, active, inFlight]);

  return { requests, duration, activeRequests, provider };
}

export function createMetrics({ instanceId, getBackends }) {
  const instruments = createExporterInstruments(instanceId, getBackends);
  const traffic = new TrafficHistory();
  return {
    traffic,
    startRequest(backendId) {
      const start = performance.now();
      let completed = false;
      instruments?.activeRequests.add(1);
      return (statusCode) => {
        if (completed) return;
        completed = true;
        const durationMs = performance.now() - start;
        traffic.record(statusCode, durationMs);
        if (!instruments) return;
        const attributes = { 'http.response.status_code': statusCode };
        if (backendId != null) attributes['backend.id'] = backendId;
        instruments.activeRequests.add(-1);
        instruments.requests.add(1, attributes);
        instruments.duration.record(durationMs / 1000, attributes);
      };
    },
    shutdown: async () => instruments?.provider.shutdown(),
  };
}

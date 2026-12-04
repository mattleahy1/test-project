import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

function checkFields(object, fields, label) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    throw new Error(`${label} must be an object`);
  }
  for (const field of Object.keys(object)) {
    if (!fields.includes(field)) throw new Error(`Unknown ${label} field: ${field}`);
  }
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function origin(value) {
  // Accept an origin only. A request's path and credentials belong to the client request.
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) {
    throw new Error('Backend URL must be an HTTP or HTTPS origin');
  }
  const url = new URL(value);
  if (url.port === '0') throw new Error('Backend port must be positive');
  return url.origin;
}

export function readConfig(path) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  checkFields(config, ['strategy', 'backends', 'minActive', 'targetInFlight', 'scaleInDelayMs'], 'config');
  if (!Array.isArray(config.backends) || config.backends.length === 0) {
    throw new Error('backends must contain at least one machine');
  }
  const ids = new Set();
  const origins = new Set();
  const backends = config.backends.map((backend) => {
    checkFields(backend, ['id', 'url'], 'backend');
    const { id } = backend;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
      throw new Error('Backend id must be 1–64 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
    }
    const url = origin(backend.url);
    if (ids.has(id) || origins.has(url)) throw new Error('Backend ids and origins must be unique');
    ids.add(id);
    origins.add(url);
    return { id, url };
  });
  const { strategy = 'round-robin', minActive = 1, targetInFlight = 16, scaleInDelayMs = 60000 } = config;
  if (!['round-robin', 'least-connections'].includes(strategy)) throw new Error('Unknown strategy');
  return {
    strategy, backends,
    minActive: integer(minActive, 1, backends.length, 'minActive'),
    targetInFlight: integer(targetInFlight, 1, Number.MAX_SAFE_INTEGER, 'targetInFlight'),
    scaleInDelayMs: integer(scaleInDelayMs, 0, 2147483647, 'scaleInDelayMs'),
  };
}

export function settings(env = process.env) {
  function number(name, fallback, max = 2147483647) {
    return integer(Number(env[name] ?? fallback), 1, max, name);
  }
  const healthPath = env.HEALTH_PATH ?? '/healthz';
  if (!/^\/(?!\/)[\x21-\x7e]*$/.test(healthPath) || /[\\#]/.test(healthPath)) {
    throw new Error('HEALTH_PATH must be a path starting with a single slash');
  }
  return {
    configPath: env.BALANCER_CONFIG ?? 'balancer.json',
    host: env.HOST ?? '0.0.0.0',
    port: integer(Number(env.PORT ?? 8080), 0, 65535, 'PORT'),
    adminHost: env.ADMIN_HOST ?? '127.0.0.1',
    adminPort: integer(Number(env.ADMIN_PORT ?? 8081), 0, 65535, 'ADMIN_PORT'),
    instanceId: env.INSTANCE_ID || `${hostname()}-${randomUUID()}`,
    healthPath,
    healthIntervalMs: number('HEALTH_INTERVAL_MS', 5000),
    healthTimeoutMs: number('HEALTH_TIMEOUT_MS', 2000),
    upstreamTimeoutMs: number('UPSTREAM_TIMEOUT_MS', 30000),
    drainTimeoutMs: number('DRAIN_TIMEOUT_MS', 30000),
  };
}

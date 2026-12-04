import http from 'node:http';
import { adminHandler } from './admin.js';
import { readConfig, settings } from './config.js';
import { startHealthChecks } from './health.js';
import { createMetrics } from './metrics.js';
import { Pool } from './pool.js';
import { createProxyHandler } from './proxy.js';

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function drain(server, timeoutMs) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => {
      clearTimeout(timeout);
      resolve();
    });
    const timeout = setTimeout(() => server.closeAllConnections(), timeoutMs);
  });
}

async function main() {
  const options = settings();
  let config = readConfig(options.configPath);
  let generation = 1;
  const pool = new Pool(config);
  const metrics = createMetrics({ instanceId: options.instanceId, getBackends: () => pool.snapshot() });
  const startedAt = new Date(metrics.traffic.startedAtMs).toISOString();
  const proxy = http.createServer(createProxyHandler({ pool, metrics, upstreamTimeoutMs: options.upstreamTimeoutMs }));
  let stopping = false;
  const admin = http.createServer(adminHandler(() => {
    const backends = pool.snapshot();
    return {
      schemaVersion: 1,
      instanceId: options.instanceId,
      startedAt, generation,
      ready: !stopping && backends.some((backend) => backend.healthy && backend.active),
      strategy: config.strategy,
      scaling: {
        minActive: config.minActive,
        targetInFlight: config.targetInFlight,
        scaleInDelayMs: config.scaleInDelayMs,
      },
      backends,
    };
  }, () => metrics.traffic.snapshot()));
  let health;
  async function stop() {
    if (stopping) return;
    stopping = true;
    health?.stop();
    await Promise.all([drain(proxy, options.drainTimeoutMs), drain(admin, options.drainTimeoutMs)]);
    await metrics.shutdown();
  }

  try {
    await listen(admin, options.adminHost, options.adminPort);
    await listen(proxy, options.host, options.port);
    health = startHealthChecks(pool, options);
  } catch (error) {
    await stop();
    throw error;
  }

  process.on('SIGHUP', () => {
    if (stopping) return;
    try {
      const next = readConfig(options.configPath);
      pool.reconfigure(next);
      config = next;
      generation++;
      health.refresh();
      console.info(`Applied config generation ${generation}`);
    } catch (error) {
      console.error(`Config reload rejected: ${error.message}`);
    }
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => stop().catch((error) => {
      console.error(`Shutdown failed: ${error.message}`);
      process.exitCode = 1;
    }));
  }
  console.info(`Load balancer ${options.instanceId} (pid ${process.pid}) listening on ${options.host}:${proxy.address().port}, admin on ${options.adminHost}:${admin.address().port}`);
}

main().catch((error) => {
  console.error(`Startup failed: ${error.message}`);
  process.exitCode = 1;
});

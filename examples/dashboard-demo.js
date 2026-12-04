// A loopback-only fleet for exploring the dashboard with real proxy requests.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from '../src/dashboard-server.js';

const host = '127.0.0.1';
const children = [];
const servers = [];
let trafficTimer;
const dir = await mkdtemp(join(tmpdir(), 'fleet-dashboard-demo-'));
let stopping = false;
let lastViewed = performance.now();

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(trafficTimer);
  await Promise.all(children.map(async (child) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }));
  await Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
  await rm(dir, { recursive: true, force: true });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

async function listen(server, port = 0) {
  if (stopping) throw new Error('Demo is stopping');
  servers.push(server);
  const listening = once(server, 'listening');
  server.listen(port, host);
  await listening;
  return `http://${host}:${server.address().port}`;
}

async function backend(id, baseDelay) {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('ok');
    const delay = baseDelay + 12 * (1 + Math.sin(performance.now() / 7000));
    setTimeout(() => res.end(id), delay);
  });
  return { id, url: await listen(server) };
}

async function replica(id, strategy, backends) {
  const config = join(dir, id + '.json');
  await writeFile(config, JSON.stringify({ strategy, minActive: 2, backends }));
  if (stopping) throw new Error('Demo is stopping');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url))], {
    env: {
      ...process.env, INSTANCE_ID: id, BALANCER_CONFIG: config,
      HOST: host, PORT: '0', ADMIN_HOST: host, ADMIN_PORT: '0',
      HEALTH_PATH: '/healthz', OTEL_SDK_DISABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      const error = new Error(`${id} exited (${signal ?? code})`);
      reject(error);
      if (stopping) return;
      console.error(error.message);
      process.exitCode = 1;
      void stop();
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      const address = line.match(/listening on (127\.0\.0\.1:\d+), admin on (127\.0\.0\.1:\d+)/);
      if (address) resolve({ proxy: 'http://' + address[1], admin: 'http://' + address[2] });
    });
  });
}

try {
  const port = Number(process.env.DASHBOARD_PORT ?? 8090);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid DASHBOARD_PORT');
  const backends = [await backend('app-1', 12), await backend('app-2', 48)];
  const east = await replica('demo-east', 'round-robin', backends);
  const west = await replica('demo-west', 'least-connections', backends);
  const dashboard = createDashboardServer({ targets: [east.admin, west.admin] });
  dashboard.on('request', () => { lastViewed = performance.now(); });
  const url = await listen(dashboard, port);
  console.info(`Demo dashboard: ${url} (pid ${process.pid}). Press Ctrl-C to stop the demo fleet.`);
  // Keep the traffic local and pause it after one minute without dashboard activity.
  trafficTimer = setInterval(() => {
    if (performance.now() - lastViewed > 60_000) return;
    for (const [replica, phase] of [[east, 0], [west, 2]]) {
      const count = Math.round(2 + 2 * Math.sin(performance.now() / 11000 + phase));
      for (let i = 0; i < count; i++) {
        fetch(replica.proxy, { signal: AbortSignal.timeout(2000) })
          .then(response => response.arrayBuffer()).catch(() => {});
      }
    }
  }, 500);
} catch (error) {
  if (!stopping) {
    console.error(`Demo failed to start: ${error.message}`);
    process.exitCode = 1;
  }
  await stop();
}

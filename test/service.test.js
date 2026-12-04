import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function until(read, description) {
  const deadline = performance.now() + 5000;
  do {
    const result = await read();
    if (result) return result;
    await delay(15);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

async function startOrigin(t, id) {
  const origin = { healthy: true, heldResponse: null };
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(origin.healthy ? 200 : 503);
      return res.end();
    }
    if (req.url === '/hold') {
      origin.heldResponse = res;
      return res.write(id);
    }
    res.end(id);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  origin.config = { id, url: `http://127.0.0.1:${server.address().port}` };
  return origin;
}

test('service scales out, drains a removed origin, reloads safely, and recovers readiness', { timeout: 30000 }, async t => {
  const a = await startOrigin(t, 'a');
  const b = await startOrigin(t, 'b');
  const dir = await mkdtemp(join(tmpdir(), 'balancer-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'balancer.json');
  const configure = (...origins) => writeFile(configPath, JSON.stringify({
    backends: origins.map(origin => origin.config),
    strategy: 'least-connections', targetInFlight: 1,
  }));
  await configure(a);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url))], {
    env: {
      ...process.env,
      BALANCER_CONFIG: configPath, INSTANCE_ID: 'integration-test',
      HOST: '127.0.0.1', PORT: '0', ADMIN_HOST: '127.0.0.1', ADMIN_PORT: '0',
      HEALTH_PATH: '/healthz', HEALTH_INTERVAL_MS: '25', HEALTH_TIMEOUT_MS: '500',
      UPSTREAM_TIMEOUT_MS: '15000', DRAIN_TIMEOUT_MS: '5000', OTEL_METRICS_EXPORTER: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });

  const addresses = await until(() => {
    assert.equal(child.exitCode, null, `Service exited during startup: ${logs}`);
    return logs.match(/listening on (127\.0\.0\.1:\d+), admin on (127\.0\.0\.1:\d+)/);
  }, 'the proxy and admin ports');
  const [proxy, admin] = addresses.slice(1).map(address => `http://${address}`);
  const get = (url, options) => fetch(url, { signal: AbortSignal.timeout(15000), ...options });
  const status = async () => (await get(admin + '/v1/status')).json();
  const httpStatus = async url => {
    const response = await get(url);
    await response.arrayBuffer();
    return response.status;
  };

  await until(async () => (await status()).ready, 'initial readiness');
  const initial = await status();
  assert.equal(initial.schemaVersion, 1);
  assert.equal(initial.instanceId, 'integration-test');
  assert.equal(initial.generation, 1);
  assert.equal(initial.strategy, 'least-connections');
  assert.deepEqual(initial.backends.map(node => [node.id, node.active]), [['a', true]]);
  assert.equal(await (await get(proxy)).text(), 'a');
  const writeAttempt = await get(admin + '/v1/status', { method: 'POST' });
  assert.equal(writeAttempt.status, 405);
  await writeAttempt.arrayBuffer();

  await configure(a, b);
  child.kill('SIGHUP');
  const expanded = await until(async () => {
    const state = await status();
    return state.generation === 2 && state.backends[1]?.healthy && state;
  }, 'the newly added standby to pass its health check');
  assert.deepEqual(expanded.backends.map(node => [node.id, node.active]), [['a', true], ['b', false]]);

  const held = await get(proxy + '/hold');
  assert.ok(a.heldResponse);
  assert.equal(await (await get(proxy)).text(), 'b');
  const busy = await status();
  assert.deepEqual(busy.backends.map(node => [node.id, node.active, node.inFlight]), [
    ['a', true, 1], ['b', true, 0],
  ]);

  await configure(b);
  child.kill('SIGHUP');
  await until(async () => (await status()).generation === 3, 'removal of the first origin');
  assert.deepEqual((await status()).backends.map(node => node.id), ['b']);
  assert.equal(await (await get(proxy)).text(), 'b');
  a.heldResponse.end('-complete');
  assert.equal(await held.text(), 'a-complete');

  await writeFile(configPath, JSON.stringify({ backends: [] }));
  child.kill('SIGHUP');
  await until(() => logs.includes('Config reload rejected'), 'invalid configuration rejection');
  assert.equal((await status()).generation, 3);
  assert.equal(await (await get(proxy)).text(), 'b');

  b.healthy = false;
  await until(async () => await httpStatus(admin + '/readyz') === 503, 'loss of readiness');
  assert.equal(await httpStatus(admin + '/healthz'), 200);
  assert.equal(await httpStatus(proxy), 503);
  b.healthy = true;
  await until(async () => await httpStatus(admin + '/readyz') === 200, 'recovery of readiness');
  assert.equal(await (await get(proxy)).text(), 'b');

  const finalResponse = await get(proxy + '/hold');
  child.kill('SIGTERM');
  await until(async () => {
    try {
      await httpStatus(admin + '/healthz');
      return false;
    } catch (error) {
      if (['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(error?.cause?.code)) return true;
      throw error;
    }
  }, 'listeners to close during shutdown');
  b.heldResponse.end('-drained');
  assert.equal(await finalResponse.text(), 'b-drained');
  assert.deepEqual(await exited, [0, null], logs);
});

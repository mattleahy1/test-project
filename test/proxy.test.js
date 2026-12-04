import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { createProxyHandler } from '../src/proxy.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return new URL('http://127.0.0.1:' + server.address().port);
}

async function fixture(t, backend, upstreamTimeoutMs = 2000) {
  const origin = backend && await listen(t, http.createServer(backend));
  const starts = [], ends = [];
  let releases = 0;
  const handler = createProxyHandler({
    pool: {
      acquire: () => origin && { id: 'one', url: origin.href, release() { releases++; } },
    },
    metrics: {
      startRequest(id) {
        starts.push(id);
        return status => ends.push(status);
      },
    },
    upstreamTimeoutMs,
  });
  const proxy = await listen(t, http.createServer(handler));
  return { origin, proxy, starts, ends, get releases() { return releases; } };
}

function incomingResponse(req) {
  return once(req, 'response').then(([res]) => res);
}

test('streams raw paths to the configured origin and rebuilds forwarding headers', async t => {
  let captured;
  const f = await fixture(t, async (req, res) => {
    captured = { headers: req.headers, url: req.url, body: await text(req) };
    res.writeHead(201, {
      connection: 'keep-alive, x-local-response',
      'x-local-response': 'private', 'x-end-to-end': 'public',
      'set-cookie': ['x=1', 'y=2'],
    });
    res.end('ok');
  });
  const path = '//example.invalid/a%2Fb?x=%26&x=1';
  const request = http.request(f.proxy, { method: 'POST', path, headers: {
    host: 'example.org:8080', connection: 'keep-alive, x-local-request',
    'x-local-request': 'private', forwarded: 'for=unknown', 'x-real-ip': 'unknown',
    'x-forwarded-for': 'unknown', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
    'x-forwarded-host': 'other.example', 'x-end-to-end': 'public',
  } });
  const responsePromise = incomingResponse(request);
  request.end('hello');
  const response = await responsePromise;
  assert.equal(await text(response), 'ok');
  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.headers['set-cookie'], ['x=1', 'y=2']);
  assert.equal(response.headers['x-local-response'], undefined);
  assert.equal(response.headers['x-end-to-end'], 'public');
  assert.equal(captured.url, path);
  assert.equal(captured.body, 'hello');
  assert.equal(captured.headers.host, f.origin.host);
  assert.equal(captured.headers['x-end-to-end'], 'public');
  assert.equal(captured.headers['x-forwarded-host'], 'example.org:8080');
  assert.equal(captured.headers['x-forwarded-proto'], 'http');
  assert.equal(captured.headers['x-forwarded-for'], '127.0.0.1');
  for (const name of ['x-local-request', 'forwarded', 'x-real-ip', 'x-forwarded-port']) {
    assert.equal(captured.headers[name], undefined);
  }
  assert.deepEqual(f.starts, ['one']);
  assert.deepEqual(f.ends, [201]);
  assert.equal(f.releases, 1);
});

test('streams a partial upload and response while the lease is active', { timeout: 5000 }, async t => {
  const f = await fixture(t, (req, res) => {
    req.on('data', chunk => res.write(chunk));
    req.on('end', () => res.end());
  });
  const request = http.request(f.proxy, { method: 'GET', headers: { 'transfer-encoding': 'chunked' } });
  const responsePromise = incomingResponse(request);
  request.write('first');
  const res = await responsePromise;
  const chunks = res[Symbol.asyncIterator]();
  assert.equal((await chunks.next()).value.toString(), 'first');
  assert.equal(f.releases, 0);
  request.end('last');
  assert.equal((await chunks.next()).value.toString(), 'last');
  assert.equal((await chunks.next()).done, true);
  assert.equal(f.releases, 1);
  assert.deepEqual(f.ends, [200]);
});

test('rejects an absolute-form request target and reports an empty pool', async t => {
  const f = await fixture(t, null);
  for (const [path, expected] of [['http://example.invalid/', 400], ['/ok', 503]]) {
    const res = await incomingResponse(http.get(f.proxy, { path }));
    assert.equal(res.statusCode, expected);
    await text(res);
  }
  assert.deepEqual(f.starts, [null, null]);
  assert.deepEqual(f.ends, [400, 503]);
  assert.equal(f.releases, 0);
});

test('reports backend failures and bounds an idle upstream', async t => {
  const f = await fixture(t, (req) => {
    if (req.url === '/disconnect') req.socket.destroy();
  }, 100);
  for (const [path, expected] of [['/disconnect', 502], ['/idle', 504]]) {
    const res = await incomingResponse(http.get(f.proxy, { path }));
    assert.equal(res.statusCode, expected);
    await text(res);
  }
  assert.deepEqual(f.ends, [502, 504]);
  assert.equal(f.releases, 2);
});

test('treats an unrecognized status class as a bad gateway and serves the next request', async t => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(req.url === '/unrecognized' ? 600 : 204);
    res.end();
  });
  for (const [path, expected] of [['/unrecognized', 502], ['/ok', 204]]) {
    const res = await incomingResponse(http.get(f.proxy, { path }));
    assert.equal(res.statusCode, expected);
    await text(res);
  }
  assert.deepEqual(f.ends, [502, 204]);
  assert.equal(f.releases, 2);
});

test('terminates a truncated response and records the upstream failure', { timeout: 5000 }, async t => {
  let truncate;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-length': 20 });
    res.write('partial');
    truncate = () => res.destroy();
  });
  const res = await incomingResponse(http.get(f.proxy));
  const body = text(res);
  truncate();
  await assert.rejects(body);
  assert.deepEqual(f.ends, [502]);
  assert.equal(f.releases, 1);
});

test('client cancellation closes the upstream and releases exactly once', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const f = await fixture(t, (_req, res) => {
    res.once('close', closed.resolve);
    res.write('waiting');
  });
  const res = await incomingResponse(http.get(f.proxy));
  assert.equal(f.releases, 0);
  res.destroy();
  await closed.promise;
  assert.deepEqual(f.ends, [499]);
  assert.equal(f.releases, 1);
});

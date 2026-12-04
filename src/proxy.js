import http from 'node:http';
import https from 'node:https';

const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function endToEndHeaders(headers) {
  const nominated = new Set((headers.connection ?? '').toLowerCase().split(',').map(name => name.trim()));
  const result = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    if (!hopHeaders.has(name) && !nominated.has(name)) result[name] = value;
  }
  return result;
}

function requestHeaders(req, target) {
  const headers = endToEndHeaders(req.headers);
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) {
      delete headers[name];
    }
  }
  headers.host = target.host;
  if (req.socket.remoteAddress) headers['x-forwarded-for'] = req.socket.remoteAddress;
  headers['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
  // Node does not default to chunked framing for every method (e.g. GET).
  if (!headers['content-length'] && (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
    headers['transfer-encoding'] = 'chunked';
  }
  return headers;
}

function unsupportedTransferCoding(headers) {
  const coding = headers['transfer-encoding'];
  return coding !== undefined && coding.trim().toLowerCase() !== 'chunked';
}

function requestRejection(req) {
  if (!req.url.startsWith('/') && !(req.method === 'OPTIONS' && req.url === '*')) return 400;
  if (unsupportedTransferCoding(req.headers)) return 501;
  return null;
}

export function createProxyHandler({ pool, metrics, upstreamTimeoutMs }) {
  return function proxy(req, res) {
    const rejection = requestRejection(req);
    const lease = rejection === null ? pool.acquire() : null;
    const endMetric = metrics.startRequest(lease?.id ?? null);
    let upstream, connectTimer, failure;
    let finished = false;

    function finish(status) {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimer);
      lease?.release();
      endMetric(status);
    }

    function cancelUpstream() {
      if (!upstream) return;
      req.unpipe(upstream);
      upstream.destroy();
    }

    function clientClosed() {
      if (finished) return;
      finish(failure ?? 499);
      cancelUpstream();
      res.destroy();
    }

    function fail(status) {
      if (finished || failure) return;
      failure = status;
      clearTimeout(connectTimer);
      cancelUpstream();
      req.resume();
      if (res.headersSent) {
        finish(status);
        res.destroy();
      } else {
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(http.STATUS_CODES[status] + '\n');
      }
    }

    req.once('error', clientClosed);
    res.once('error', clientClosed);
    res.once('close', clientClosed);
    res.once('finish', () => {
      finish(failure ?? res.statusCode);
      // A backend may send a final response before it consumes the upload.
      if (upstream && !upstream.writableFinished) {
        cancelUpstream();
        req.resume();
      }
    });

    if (!lease) return fail(rejection ?? 503);

    function forwardResponse(incoming) {
      incoming.once('error', () => fail(502));
      if (finished || failure) return incoming.destroy();
      if (incoming.statusCode < 200 || incoming.statusCode > 599 || unsupportedTransferCoding(incoming.headers)) {
        return fail(502);
      }
      try {
        res.writeHead(incoming.statusCode, endToEndHeaders(incoming.headers));
        res.flushHeaders();
      } catch {
        return fail(502);
      }
      incoming.pipe(res);
    }

    try {
      const target = new URL(lease.url);
      const transport = target.protocol === 'https:' ? https : http;
      // Keep the origin and raw request-target separate, including paths starting with "//".
      upstream = transport.request(target, {
        method: req.method,
        path: req.url,
        headers: requestHeaders(req, target),
      }, forwardResponse);
    } catch {
      return fail(502);
    }
    upstream.once('error', () => fail(502));
    upstream.once('upgrade', (_response, socket) => {
      socket.destroy();
      fail(502);
    });
    // Socket inactivity timeouts only begin after connect. Also bound DNS and the TLS handshake.
    connectTimer = setTimeout(() => fail(504), upstreamTimeoutMs);
    upstream.once('socket', socket => {
      const connected = () => clearTimeout(connectTimer);
      if (socket.connecting || socket.secureConnecting) {
        socket.once(socket.encrypted ? 'secureConnect' : 'connect', connected);
      } else {
        connected();
      }
    });
    upstream.setTimeout(upstreamTimeoutMs, () => fail(504));
    req.pipe(upstream);
  };
}

export function adminHandler(getStatus, getTraffic) {
  return (req, res) => {
    function send(status, body, headers = {}) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(405, { error: 'Method not allowed' }, { allow: 'GET, HEAD' });
    }
    switch (req.url.split('?', 1)[0]) {
      case '/healthz':
        return send(200, { live: true });
      case '/readyz': {
        const { ready } = getStatus();
        return send(ready ? 200 : 503, { ready });
      }
      case '/v1/status':
        return send(200, getStatus());
      case '/v1/dashboard-snapshot':
        return send(200, { ...getStatus(), traffic: getTraffic() });
      default:
        return send(404, { error: 'Unknown endpoint' });
    }
  };
}

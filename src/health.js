import http from 'node:http';
import https from 'node:https';

function probe(target, path, signal) {
  const origin = new URL(target.url);
  const transport = origin.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = transport.get(origin, { path, signal, agent: false }, (res) => {
      resolve(res.statusCode >= 200 && res.statusCode < 300);
      res.destroy();
    });
    req.on('error', () => resolve(false));
  });
}

export function startHealthChecks(pool, { healthPath, healthTimeoutMs, healthIntervalMs }) {
  const stop = new AbortController();
  let timer;
  let running = false;
  let requested = false;

  async function refresh() {
    if (stop.signal.aborted) return;
    clearTimeout(timer);
    if (running) {
      requested = true;
      return;
    }
    running = true;
    do {
      requested = false;
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(healthTimeoutMs)]);
      await Promise.all(Array.from(pool.healthTargets(), async (target) => {
        const healthy = await probe(target, healthPath, signal);
        if (!stop.signal.aborted) target.report(healthy);
      }));
      if (!stop.signal.aborted) pool.maintain();
    } while (requested && !stop.signal.aborted);
    running = false;
    if (!stop.signal.aborted) timer = setTimeout(refresh, healthIntervalMs);
  }

  refresh();
  return {
    refresh,
    stop() {
      clearTimeout(timer);
      stop.abort();
    },
  };
}

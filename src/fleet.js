export const stepMs = 10_000;
const retainedMs = 60 * 60_000;

function nonnegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validBackend(b) {
  return b && typeof b.id === 'string' && typeof b.url === 'string' &&
    typeof b.healthy === 'boolean' && typeof b.healthChecked === 'boolean' &&
    typeof b.active === 'boolean' && nonnegativeInt(b.inFlight);
}

function validBucket(b) {
  return b && nonnegativeInt(b.t) && b.t % stepMs === 0 && nonnegativeInt(b.count) &&
    nonnegativeInt(b.errors) && b.errors <= b.count && Number.isFinite(b.durationMs) &&
    b.durationMs >= 0 && (b.count > 0 || b.durationMs === 0);
}

function parseSnapshot(snapshot) {
  const traffic = snapshot?.traffic;
  if (typeof snapshot?.instanceId !== 'string' || !snapshot.instanceId.trim() ||
      typeof snapshot.ready !== 'boolean' || typeof snapshot.strategy !== 'string' ||
      !Array.isArray(snapshot.backends) || !snapshot.backends.every(validBackend) ||
      traffic?.stepMs !== stepMs || !nonnegativeInt(traffic.startedAtMs) ||
      (traffic.sampledAtMs !== undefined &&
        (!nonnegativeInt(traffic.sampledAtMs) || traffic.sampledAtMs < traffic.startedAtMs)) ||
      !Array.isArray(traffic.buckets) || traffic.buckets.length > retainedMs / stepMs + 1 ||
      !traffic.buckets.every(validBucket)) {
    throw new Error('Incompatible dashboard snapshot');
  }
  const buckets = new Map(traffic.buckets.map(b => [b.t, b]));
  if (buckets.size !== traffic.buckets.length) throw new Error('Duplicate traffic buckets');
  return { ...snapshot, buckets };
}

function emptyBin(t) {
  return { t, coveredMs: 0, count: 0, errors: 0, durationMs: 0, partial: false };
}

function seriesPoint(bin) {
  return {
    t: bin.t,
    rate: bin.coveredMs ? bin.count * 1000 / bin.coveredMs : null,
    latencyMs: bin.count ? bin.durationMs / bin.count : null,
    partial: bin.partial || bin.coveredMs < stepMs,
  };
}

function summary(bins, backends, known) {
  let requests = 0, errors = 0, durationMs = 0, coveredMs = 0;
  for (const bin of bins) {
    requests += bin.count;
    errors += bin.errors;
    durationMs += bin.durationMs;
    coveredMs += bin.coveredMs;
  }
  return {
    requests: coveredMs ? requests : null,
    errors: coveredMs ? errors : null,
    rate: coveredMs ? requests * 1000 / coveredMs : null,
    latencyMs: requests ? durationMs / requests : null,
    healthy: known ? backends.filter(b => b.healthChecked && b.healthy).length : null,
    checked: known ? backends.filter(b => b.healthChecked).length : null,
    total: known ? backends.length : null,
    inFlight: known ? backends.reduce((n, b) => n + b.inFlight, 0) : null,
    partial: bins.some(b => b.partial || b.coveredMs < stepMs),
  };
}

// Compare bins from the same wall-clock interval across every replica. A sparse
// bin is an observed zero only inside that process's retained lifetime.
export function fleetView(samples, asOf, minutes) {
  const end = Math.floor(asOf / stepMs) * stepMs;
  const times = Array.from({ length: minutes * 60_000 / stepMs }, (_, i) => end - minutes * 60_000 + i * stepMs);
  const combined = times.map(emptyBin);
  const seen = new Set();
  const instances = samples.map(({ origin, snapshot, error }) => {
    let data = null;
    if (!error) {
      try {
        const parsed = parseSnapshot(snapshot);
        if (seen.has(parsed.instanceId)) throw new Error('Duplicate instance ID: ' + parsed.instanceId);
        seen.add(parsed.instanceId);
        data = parsed;
      } catch (reason) {
        error = reason.message;
      }
    }
    const available = data !== null;
    const backends = data?.backends ?? [];
    const bins = times.map(emptyBin);
    if (available) {
      const sampledEnd = Math.floor((data.traffic.sampledAtMs ?? asOf) / stepMs) * stepMs;
      const start = Math.max(data.traffic.startedAtMs, sampledEnd - retainedMs);
      for (const bin of bins) {
        const binEnd = bin.t + stepMs;
        if (binEnd <= start || binEnd > sampledEnd) continue;
        bin.coveredMs = binEnd - Math.max(start, bin.t);
        const event = data.buckets.get(bin.t);
        if (!event) continue;
        bin.count = event.count;
        bin.errors = event.errors;
        bin.durationMs = event.durationMs;
      }
    }
    for (const [index, bin] of bins.entries()) {
      const fleet = combined[index];
      fleet.coveredMs = Math.max(fleet.coveredMs, bin.coveredMs);
      fleet.partial ||= bin.coveredMs < stepMs;
      fleet.count += bin.count;
      fleet.errors += bin.errors;
      fleet.durationMs += bin.durationMs;
    }
    return {
      key: origin, origin, available, error: error ?? null,
      instanceId: typeof snapshot?.instanceId === 'string' ? snapshot.instanceId : null,
      ready: data?.ready ?? null, strategy: data?.strategy ?? null,
      startedAt: data?.startedAt ?? null, generation: data?.generation ?? null,
      scaling: data?.scaling ?? null, backends,
      summary: summary(bins, backends, available),
      series: bins.map(seriesPoint),
    };
  });
  const fleetBackends = instances.flatMap(instance => instance.backends);
  return {
    asOf, minutes, stepMs, instances,
    fleet: {
      partial: instances.some(instance => !instance.available),
      summary: summary(combined, fleetBackends, seen.size > 0),
      series: combined.map(seriesPoint),
    },
  };
}

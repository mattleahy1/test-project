const stepMs = 10_000;
const intervalsPerHour = 360;

// One slot for each completed interval plus the interval currently in progress.
export class TrafficHistory {
  #slots = new Array(intervalsPerHour + 1);
  #now;

  constructor(now = Date.now) {
    this.#now = now;
    this.startedAtMs = now();
  }

  record(statusCode, durationMs) {
    const tick = Math.floor(this.#now() / stepMs);
    const index = tick % this.#slots.length;
    const t = tick * stepMs;
    let bucket = this.#slots[index];
    if (bucket?.t !== t) {
      bucket = { t, count: 0, errors: 0, durationMs: 0 };
      this.#slots[index] = bucket;
    }
    bucket.count++;
    if (statusCode >= 500) bucket.errors++;
    bucket.durationMs += durationMs;
  }

  snapshot() {
    const sampledAtMs = this.#now();
    const current = Math.floor(sampledAtMs / stepMs);
    const first = Math.max(Math.floor(this.startedAtMs / stepMs), current - intervalsPerHour);
    const buckets = [];
    for (let tick = first; tick <= current; tick++) {
      const t = tick * stepMs;
      const bucket = this.#slots[tick % this.#slots.length];
      if (bucket?.t === t) buckets.push({ ...bucket });
      else if (tick === current) buckets.push({ t, count: 0, errors: 0, durationMs: 0 });
    }
    return { stepMs, startedAtMs: this.startedAtMs, sampledAtMs, buckets };
  }
}

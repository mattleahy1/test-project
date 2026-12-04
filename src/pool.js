// All selection and lease accounting runs synchronously on the event loop.
// The lease retains its original record when configuration replaces an origin.
export class Pool {
  #backends = new Map();
  #config;
  #now;
  #lastSelected = null;
  #underutilizedSince = null;
  #probeSequence = 0;

  constructor(config, { now = () => performance.now() } = {}) {
    this.#now = now;
    this.reconfigure(config);
  }

  reconfigure(config) {
    const next = new Map();
    for (const { id, url } of config.backends) {
      const existing = this.#backends.get(id);
      next.set(id, existing?.url === url ? existing : {
        id, url, healthy: false, active: false, inFlight: 0, lastProbe: 0,
      });
    }
    this.#backends = next;
    this.#config = config;
    this.#balanceCapacity();
  }

  healthTargets() {
    const sequence = ++this.#probeSequence;
    return Array.from(this.#backends.values(), (backend) => ({
      id: backend.id,
      url: backend.url,
      report: (healthy) => {
        if (this.#backends.get(backend.id) !== backend || sequence <= backend.lastProbe) return;
        backend.lastProbe = sequence;
        if (backend.healthy === healthy) return;
        backend.healthy = healthy;
        if (!healthy) backend.active = false;
        else if (backend.inFlight > 0) backend.active = true;
        this.#balanceCapacity();
      },
    }));
  }

  #balanceCapacity(incoming = 0) {
    let active = 0;
    let demand = incoming;
    for (const backend of this.#backends.values()) {
      if (backend.active) active++;
      if (backend.healthy) demand += backend.inFlight;
    }
    const required = Math.max(this.#config.minActive, Math.ceil(demand / this.#config.targetInFlight));
    if (active < required) {
      for (const backend of this.#backends.values()) {
        if (!backend.healthy || backend.active) continue;
        backend.active = true;
        if (++active >= required) break;
      }
    }
    if (active > required) this.#underutilizedSince ??= this.#now();
    else this.#underutilizedSince = null;
    return active - required;
  }

  maintain() {
    let excess = this.#balanceCapacity();
    if (excess <= 0 || this.#now() - this.#underutilizedSince < this.#config.scaleInDelayMs) return;
    // Prefer keeping the earlier configured origins, and retire only idle ones.
    for (const backend of Array.from(this.#backends.values()).reverse()) {
      if (!backend.active || backend.inFlight > 0) continue;
      backend.active = false;
      if (--excess === 0) break;
    }
    if (excess === 0) this.#underutilizedSince = null;
  }

  acquire() {
    this.#balanceCapacity(1);
    const backends = Array.from(this.#backends.values());
    const start = backends.indexOf(this.#lastSelected) + 1;
    let selected = null;
    for (let offset = 0; offset < backends.length; offset++) {
      const backend = backends[(start + offset) % backends.length];
      if (!backend.active) continue;
      if (selected === null || backend.inFlight < selected.inFlight) selected = backend;
      if (this.#config.strategy === 'round-robin') break;
    }
    if (selected === null) return null;
    this.#lastSelected = selected;
    selected.inFlight++;
    let released = false;
    return {
      id: selected.id,
      url: selected.url,
      release: () => {
        if (released) return;
        released = true;
        selected.inFlight--;
        this.#balanceCapacity();
      },
    };
  }

  snapshot() {
    return Array.from(this.#backends.values(), ({ id, url, healthy, active, inFlight, lastProbe }) => ({
      id, url, healthy, active, inFlight, healthChecked: lastProbe > 0,
    }));
  }
}

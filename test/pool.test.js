import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from '../src/pool.js';

function config(overrides = {}) {
  return {
    strategy: 'round-robin',
    minActive: 1,
    targetInFlight: 2,
    scaleInDelayMs: 100,
    backends: ['a', 'b', 'c'].map((id) => ({ id, url: `http://${id}:8080` })),
    ...overrides,
  };
}

function healthyPool(settings, clock) {
  const pool = new Pool(settings, clock);
  for (const backend of pool.healthTargets()) backend.report(true);
  return pool;
}

const activeIds = (pool) => pool.snapshot().filter((backend) => backend.active).map((backend) => backend.id);

test('admits traffic after an origin passes its first probe and fails over to a healthy standby', () => {
  const pool = new Pool(config());
  assert.equal(pool.acquire(), null);
  const [a, b] = pool.healthTargets();
  a.report(true);
  b.report(true);
  const lease = pool.acquire();
  assert.equal(lease.id, 'a');
  pool.healthTargets()[0].report(false);
  assert.deepEqual(activeIds(pool), ['b']);
  assert.equal(pool.acquire().id, 'b');
  pool.healthTargets()[1].report(false);
  assert.equal(pool.acquire(), null);
  lease.release();
  assert.equal(pool.snapshot()[0].inFlight, 0);
  pool.healthTargets()[0].report(true);
  assert.equal(pool.acquire().id, 'a');
});

test('round robin rotates across active machines and least connections rotates ties', () => {
  for (const strategy of ['round-robin', 'least-connections']) {
    const pool = healthyPool(config({ strategy, minActive: 3 }));
    const seen = [];
    for (let i = 0; i < 7; i++) {
      const lease = pool.acquire();
      seen.push(lease.id);
      lease.release();
    }
    assert.deepEqual(seen, ['a', 'b', 'c', 'a', 'b', 'c', 'a']);
  }
});

test('least connections avoids a backend carrying an unfinished response across a config reload', () => {
  const settings = config({ minActive: 3 });
  const pool = healthyPool(settings);
  const held = pool.acquire();
  pool.reconfigure({ ...settings, strategy: 'least-connections' });
  assert.equal(pool.snapshot()[0].inFlight, 1);
  for (let i = 0; i < 6; i++) {
    const lease = pool.acquire();
    assert.equal(lease.id, i % 2 === 0 ? 'b' : 'c');
    lease.release();
  }
  held.release();
  held.release();
  assert.equal(pool.snapshot()[0].inFlight, 0);
  assert.equal(pool.acquire().id, 'a');
});

test('scales out on arriving requests and handles traffic beyond configured capacity', () => {
  const pool = healthyPool(config());
  assert.deepEqual(activeIds(pool), ['a']);
  const leases = Array.from({ length: 2 }, () => pool.acquire());
  assert.deepEqual(activeIds(pool), ['a']);
  leases.push(pool.acquire());
  assert.equal(leases[2].id, 'b');
  assert.deepEqual(activeIds(pool), ['a', 'b']);
  leases.push(pool.acquire(), pool.acquire(), pool.acquire(), pool.acquire());
  assert.deepEqual(activeIds(pool), ['a', 'b', 'c']);
  assert.equal(pool.snapshot().reduce((sum, backend) => sum + backend.inFlight, 0), 7);
  for (const lease of leases) lease.release();
});

test('requires sustained lower demand to scale in and leaves busy origins active', () => {
  let time = 0;
  const pool = healthyPool(config({ strategy: 'least-connections', targetInFlight: 1 }), { now: () => time });
  const [a, b, c] = [pool.acquire(), pool.acquire(), pool.acquire()];
  c.release();
  time = 90;
  const renewed = pool.acquire();
  b.release();
  time = 100;
  pool.maintain();
  assert.deepEqual(activeIds(pool), ['a', 'b', 'c']);
  time = 190;
  pool.maintain();
  assert.deepEqual(activeIds(pool), ['a', 'c']);
  renewed.release();
  a.release();
  time = 290;
  pool.maintain();
  assert.deepEqual(activeIds(pool), ['a']);
});

test('in-flight replacements, removals, and stale health results do not affect current origins', () => {
  const settings = config({ minActive: 3 });
  const pool = healthyPool(settings);
  const a = pool.acquire();
  const b = pool.acquire();
  const oldTargets = pool.healthTargets();
  const replacement = { id: 'a', url: 'http://replacement:8080' };
  pool.reconfigure({ ...settings, minActive: 1, backends: [replacement, settings.backends[2]] });
  oldTargets[0].report(true);
  oldTargets[1].report(true);
  assert.equal(pool.snapshot()[0].healthChecked, false);
  assert.equal(pool.acquire().id, 'c');
  const first = pool.healthTargets();
  const second = pool.healthTargets();
  second[0].report(true);
  first[0].report(false);
  second[0].report(false);
  assert.equal(pool.snapshot()[0].healthy, true);
  a.release();
  b.release();
  assert.equal(pool.snapshot()[0].inFlight, 0);
  assert.deepEqual(pool.snapshot().map((item) => item.id), ['a', 'c']);
});

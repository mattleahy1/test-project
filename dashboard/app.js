const el = (id) => document.getElementById(id);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const number = (v) => {
  if (!finite(v)) return '—';
  const digits = v !== 0 && Math.abs(v) < 1 ? 2 : undefined;
  return v.toLocaleString(undefined, digits
    ? { maximumSignificantDigits: digits }
    : { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 1 });
};
const unit = (value, suffix) => finite(value) ? number(value) + ' ' + suffix : '—';
const quantity = (value, one, many = one + 's') => number(value) + ' ' + (value === 1 ? one : many);
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const shortClock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const cache = new Map();
let minutes = 5;
let failure = false;
let controller;
let timer;

function selectedKey() {
  if (!location.hash.startsWith('#instance=')) return null;
  try { return decodeURIComponent(location.hash.slice('#instance='.length)); }
  catch { return ''; }
}

function instanceLink(instance) {
  const link = document.createElement('a');
  link.className = 'instance-link';
  link.href = '#instance=' + encodeURIComponent(instance.key);
  link.textContent = instance.instanceId || instance.origin;
  return link;
}

function networkState(text, tone) {
  const node = document.createElement('span');
  node.className = 'pill';
  node.dataset.tone = tone;
  node.textContent = text;
  return node;
}

// Reuse cells, including their anchors, between polls so keyboard focus stays in place.
function updateRows(id, rows, columns, emptyText) {
  const body = el(id);
  const existing = new Map(Array.from(body.rows, (row) => [row.dataset.key, row]));
  if (!rows.length) rows = [{ key: 'empty', cells: [{ value: emptyText, css: 'table-empty', span: columns }] }];
  rows.forEach(({ key, cells }, index) => {
    const row = existing.get(key) || document.createElement('tr');
    existing.delete(key);
    row.dataset.key = key;
    cells.forEach((spec, i) => {
      const cell = row.cells[i] || row.insertCell();
      cell.className = spec.css || '';
      cell.colSpan = spec.span || 1;
      if (spec.value instanceof HTMLElement) {
        if (!cell.firstChild?.isEqualNode(spec.value)) cell.replaceChildren(spec.value);
      } else if (cell.textContent !== String(spec.value) || cell.firstElementChild) {
        cell.textContent = spec.value;
      }
    });
    while (row.cells.length > cells.length) row.deleteCell(-1);
    if (body.rows[index] !== row) body.insertBefore(row, body.rows[index] || null);
  });
  for (const row of existing.values()) row.remove();
}

function drawTables(instances, detail, known) {
  el('instances-panel').hidden = detail;
  el('backend-table').classList.toggle('detail', detail);
  el('instance-count').textContent = known ? quantity(instances.length, 'instance') : '';
  const instanceRows = instances.map(i => {
    const s = i.summary;
    const state = !i.available ? networkState('Unavailable', 'bad') : i.ready ? networkState('Ready', 'ok') : networkState('Not ready', 'warn');
    if (i.error) state.title = i.error;
    return { key: i.key, cells: [
      { value: instanceLink(i) }, { value: state },
      { value: unit(s.rate, 'req/s'), css: 'number' }, { value: unit(s.latencyMs, 'ms'), css: 'number' },
      { value: i.available ? number(s.healthy) + ' / ' + number(s.total) : '—', css: 'number' },
      { value: number(s.inFlight), css: 'number' },
    ] };
  });
  updateRows('instances', instanceRows, 6, known ? 'No configured instances.' : 'Waiting for instance data.');
  const backendRows = [];
  let observed = 0;
  for (const i of instances) {
    if (!i.available) {
      const name = i.instanceId || i.origin;
      backendRows.push({ key: JSON.stringify([i.key]), cells: [{ value: name + ' · Backend health unavailable', css: 'table-empty', span: 6 }] });
      continue;
    }
    for (const b of i.backends) {
      const health = !b.healthChecked ? networkState('Pending', 'warn') : b.healthy ? networkState('Healthy', 'ok') : networkState('Unhealthy', 'bad');
      const routing = b.active ? 'Active' : b.healthy ? 'Standby' : 'Excluded';
      backendRows.push({ key: JSON.stringify([i.key, b.id]), cells: [
        { value: b.id, css: 'backend-id' }, { value: instanceLink(i), css: 'instance-column' },
        { value: health }, { value: routing }, { value: b.url, css: 'origin' }, { value: number(b.inFlight), css: 'number' },
      ] });
      observed++;
    }
  }
  el('backend-count').textContent = known ? quantity(observed, 'backend observation') : '';
  updateRows('backends', backendRows, 6, known ? 'No backend observations.' : 'Waiting for backend data.');
}

function chartScale(max) {
  if (max <= 0) return 1;
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const rounded = [1, 2, 2.5, 5, 10].find(x => x * power >= raw);
  return rounded * power * 4;
}

class SeriesChart {
  constructor(section) {
    this.field = section.dataset.field;
    this.canvas = section.querySelector('canvas');
    this.label = section.querySelector('output');
    this.empty = section.querySelector('.chart-empty');
    this.color = getComputedStyle(section).getPropertyValue('--chart-color').trim();
    this.series = [];
    this.selection = null;
    this.canvas.addEventListener('pointermove', (event) => {
      if (!this.series.length) return;
      const position = event.clientX - this.canvas.getBoundingClientRect().left;
      const fraction = (position - this.left) / (this.width - this.left - this.right);
      this.select(Math.round(fraction * (this.series.length - 1)));
    });
    this.canvas.addEventListener('pointerleave', () => this.select(null));
    this.canvas.addEventListener('blur', () => this.select(null));
    this.canvas.addEventListener('keydown', (event) => {
      if (!this.series.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const from = this.selection ?? this.series.length - 1;
      const next = { Home: 0, End: this.series.length - 1, ArrowLeft: from - 1, ArrowRight: from + 1 };
      this.select(next[event.key]);
    });
    this.sizeObserver = new ResizeObserver(() => this.draw());
    this.sizeObserver.observe(this.canvas);
  }

  select(index) {
    this.selection = index === null ? null : Math.min(Math.max(0, index), this.series.length - 1);
    this.draw();
  }

  update(series, stepMs, message) {
    this.series = series;
    this.stepMs = stepMs;
    this.message = message;
    if (this.selection >= series.length) this.selection = null;
    this.draw();
  }

  draw() {
    const canvas = this.canvas;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const values = this.series.map(p => p[this.field]).filter(finite);
    const max = chartScale(Math.max(0, ...values));
    ctx.font = '11px system-ui, sans-serif';
    const left = Math.max(30, ...[0, 1, 2, 3, 4].map(i => ctx.measureText(number(max * i / 4)).width + 8));
    const right = 5, top = 8, bottom = height - 25;
    this.left = left; this.right = right; this.width = width;
    const x = i => left + (width - left - right) * i / Math.max(this.series.length - 1, 1);
    const y = v => bottom - (bottom - top) * v / max;
    ctx.fillStyle = '#536977';
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const value = i * max / 4;
      const lineY = Math.round(y(value)) + .5;
      ctx.beginPath(); ctx.strokeStyle = '#e4ebef'; ctx.lineWidth = 1;
      ctx.moveTo(left, lineY); ctx.lineTo(width - right, lineY); ctx.stroke();
      ctx.fillText(number(value), left - 7, lineY + 3);
    }
    if (this.series.length) {
      const tickCount = width < 360 ? 3 : 5;
      for (let i = 0; i < tickCount; i++) {
        const index = Math.round(i * (this.series.length - 1) / (tickCount - 1));
        ctx.textAlign = i === 0 ? 'left' : i === tickCount - 1 ? 'right' : 'center';
        const time = (minutes === 5 ? clock : shortClock).format(this.series[index].t);
        ctx.fillText(time, x(index), height - 6);
      }
    }
    let trace = [];
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, this.color + '24');
    gradient.addColorStop(1, this.color + '04');
    const stroke = () => {
      if (!trace.length) return;
      ctx.beginPath();
      ctx.moveTo(...trace[0]);
      for (const point of trace.slice(1)) ctx.lineTo(...point);
      ctx.strokeStyle = this.color; ctx.lineWidth = 2.2; ctx.lineJoin = 'round'; ctx.stroke();
      ctx.lineTo(trace.at(-1)[0], bottom); ctx.lineTo(trace[0][0], bottom); ctx.closePath();
      ctx.fillStyle = gradient; ctx.fill();
      if (trace.length === 1) {
        ctx.beginPath(); ctx.arc(...trace[0], 2.4, 0, Math.PI * 2); ctx.fillStyle = this.color; ctx.fill();
      }
      trace = [];
    };
    this.series.forEach((point, i) => {
      if (finite(point[this.field])) trace.push([x(i), y(point[this.field])]);
      else stroke();
    });
    stroke();
    const selected = this.selection == null ? null : this.series[this.selection];
    this.label.hidden = !selected;
    if (selected) {
      const xx = x(this.selection);
      ctx.beginPath(); ctx.strokeStyle = '#879ca8'; ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]); ctx.moveTo(xx, top); ctx.lineTo(xx, bottom); ctx.stroke(); ctx.setLineDash([]);
      const value = selected[this.field];
      if (finite(value)) {
        ctx.beginPath(); ctx.arc(xx, y(value), 3.5, 0, Math.PI * 2); ctx.fillStyle = this.color; ctx.fill();
      }
      const suffix = this.field === 'rate' ? 'req/s' : 'ms';
      this.label.textContent = clock.format(selected.t) + ' · ' + (finite(value) ? unit(value, suffix) : 'No observation') + (selected.partial ? ' · Partial coverage' : '');
    }
    this.empty.hidden = values.length > 0;
    this.empty.textContent = this.message || (this.field === 'rate' ? 'Waiting for traffic data' : 'No completed requests');
    const title = this.field === 'rate' ? 'Traffic in requests per second' : 'Mean latency in milliseconds';
    canvas.setAttribute('aria-label', title + '. ' + (values.length ? 'Use arrow keys to inspect each interval.' : this.empty.textContent + '.'));
  }
}

const charts = [...document.querySelectorAll('.chart')].map(panel => new SeriesChart(panel));

function render() {
  const data = cache.get(minutes);
  const key = selectedKey();
  const detail = key !== null;
  const sources = data?.instances || [];
  const instance = detail ? sources.find(i => i.key === key) : null;
  const scope = detail ? instance : data?.fleet;
  const instances = detail ? (instance ? [instance] : []) : sources;
  const available = sources.filter(i => i.available).length;
  const title = detail ? (instance?.instanceId || instance?.origin || 'Instance details') : 'Fleet overview';
  el('title').textContent = title;
  document.title = title + ' · Fleet Balancer';
  el('back').hidden = !detail;
  let meta = 'Connecting to load balancers…';
  if (data && detail) {
    meta = instance ? [instance.origin, instance.strategy, instance.available ? instance.ready ? 'Ready' : 'Not ready' : 'Unavailable'].filter(Boolean).join(' · ') : 'Unknown instance';
  } else if (data) {
    meta = available + ' of ' + quantity(sources.length, 'load balancer') + ' reporting';
  } else if (failure) meta = 'Fleet data unavailable';
  if (scope?.summary.partial && !data?.fleet.partial && available && (!detail || instance?.available)) {
    meta += ' · Partial ' + minutes + '-minute history';
  }
  el('scope-meta').textContent = meta;
  const state = failure || (data && !available) ? 'offline' : data?.fleet.partial ? 'partial' : data ? 'live' : 'loading';
  el('feed-state').dataset.state = state;
  el('feed-state').textContent = { offline: 'Offline', partial: 'Partial coverage', live: 'Live', loading: 'Connecting' }[state];
  el('updated').textContent = data ? 'Updated ' + clock.format(data.asOf) : '';
  let notice = '';
  if (failure) notice = data ? 'Refresh failed. Showing the last successful update from ' + clock.format(data.asOf) + '.' : 'Dashboard data could not be loaded. Retrying automatically.';
  else if (data && detail && !instance) notice = 'This instance is absent from the current fleet configuration.';
  else if (detail && instance && !instance.available) notice = 'This instance is unavailable. ' + (instance.error || '');
  else if (data && !available) notice = 'No load balancers are reporting. Check their management endpoints.';
  else if (data?.fleet.partial && !detail) notice = 'Partial fleet coverage. Totals include reporting instances only.';
  el('notice').hidden = !notice;
  el('notice').textContent = notice;
  const s = scope?.summary || {};
  el('k-rate').textContent = number(s.rate);
  el('k-latency').textContent = number(s.latencyMs);
  el('k-requests').textContent = finite(s.requests) ? quantity(s.requests, 'completed request') : 'No observed interval';
  el('k-healthy').textContent = number(s.healthy);
  el('k-total').textContent = finite(s.total) ? '/ ' + number(s.total) : '';
  const pending = s.total - s.checked, unhealthy = s.checked - s.healthy;
  el('k-health-note').textContent = finite(s.total) ? [quantity(unhealthy, 'unhealthy', 'unhealthy'), quantity(pending, 'pending', 'pending')].join(' · ') : 'Health unavailable';
  el('k-errors').textContent = number(s.errors);
  el('k-error-note').textContent = s.requests > 0 ? number(100 * s.errors / s.requests) + '% of completed requests' : '5xx responses';
  for (const chart of charts) {
    const noSource = !scope || (detail && !instance?.available) || !available;
    let message = '';
    if (noSource) message = data || failure ? 'No reporting data' : 'Connecting…';
    else if (!finite(s.requests)) message = 'Waiting for the first completed interval';
    chart.update(scope?.series || [], data?.stepMs || 10000, message);
  }
  drawTables(instances, detail, Boolean(data));
}

async function refresh() {
  clearTimeout(timer);
  controller?.abort();
  const request = new AbortController();
  controller = request;
  const range = minutes;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(9000)]);
    const response = await fetch('/api/fleet?minutes=' + range, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Fleet request failed');
    const data = await response.json();
    if (!data.fleet || !Array.isArray(data.instances) || !finite(data.asOf) || data.minutes !== range) throw new Error('Invalid fleet data');
    if (request !== controller) return;
    cache.set(range, data);
    failure = false;
  } catch {
    if (request !== controller) return;
    failure = true;
  } finally {
    if (request === controller) {
      render();
      timer = setTimeout(refresh, 5000);
    }
  }
}

for (const button of document.querySelectorAll('[data-minutes]')) {
  button.addEventListener('click', () => {
    const next = Number(button.dataset.minutes);
    if (next === minutes) return;
    minutes = next;
    for (const option of document.querySelectorAll('[data-minutes]')) {
      option.setAttribute('aria-pressed', String(Number(option.dataset.minutes) === minutes));
    }
    failure = false;
    render();
    refresh();
  });
}
document.querySelector('.skip').addEventListener('click', (event) => {
  event.preventDefault();
  el('main').focus();
});
window.addEventListener('hashchange', () => {
  render();
  el('main').focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
render();
refresh();

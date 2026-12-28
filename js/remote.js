// Server mode: the page is served by the Parapull server (e.g. on a NAS). Jobs run there and this
// mirror object exposes the same fields and methods as Downloader, fed by server-sent events, so the
// existing grid, timeline, lanes and stats render unchanged.

export async function detectServer() {
  try {
    const r = await fetch('api/health', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j.server ? j : null;
  } catch { return null; }
}

export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(`api/${path}`, {
    method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
  return j;
}

const RUNNING = new Set(['queued', 'building', 'downloading']);

export class RemoteJob {
  constructor(id, { connections = 0, onLog, onUpdate } = {}) {
    Object.assign(this, { id, connections, onLog, onUpdate });
    this.pieces = []; this.timeline = []; this.connBytes = new Array(connections).fill(0);
    this.downloaded = 0; this.status = 'downloading'; this.serverStatus = 'queued';
    this.merge = { done: 0, total: 0 }; this.splits = 0; this.peak = 0; this.cellSize = null; this.hls = false;
    this._speed = 0; this._stats = { bytes: 0, wall: 0, recv: 0, latency: 0, requests: 0, single: 0, avg: 0, perConn: 0, speedup: 0 };
    this.tEnd = null; this.error = null; this.files = []; this.note = null;
    this._waiters = []; this._sorted = null; this._sortedLen = -1;
  }

  connect() {
    this.es?.close();
    this.es = new EventSource(`api/jobs/${this.id}/events`);
    this.es.onmessage = (ev) => this.#apply(JSON.parse(ev.data));
    return this;
  }

  close() { this.es?.close(); }

  #apply(m) {
    const off = performance.now() - m.t;
    const conv = (x) => (x == null ? null : x + off);
    this.serverStatus = m.status;
    this.error = m.error; this.note = m.note; this.files = m.files ?? []; this.name = m.name;
    this.peak = Math.max(this.peak, m.peak ?? 0);
    for (const l of m.logs ?? []) this.onLog?.(l.replace(/^\S+\s+/, ''));
    this.status = m.status === 'downloading' ? (m.dlStatus === 'merging' ? 'merging' : 'downloading')
      : RUNNING.has(m.status) ? 'downloading' : m.status === 'cancelled' ? 'idle' : m.status;
    if (m.stats) this._stats = m.stats;
    if (!m.empty) {
      if (m.reset) { this.pieces = []; this.timeline = []; this._sortedLen = -1; }
      Object.assign(this, { downloaded: m.downloaded, merge: m.merge, splits: m.splits, connections: m.connections,
        cellSize: m.cellSize, hls: m.hls, connBytes: m.connBytes });
      this._speed = m.speed;
      this.tEnd = conv(m.tEnd);
      for (const [i, state, got, size, conn, start, end, doneAt, expect, duration, kind, seq, from] of m.pieces) {
        const p = (this.pieces[i] ||= { i });
        Object.assign(p, { state, got, size, conn, start, end, doneAt: conv(doneAt), expect, duration, kind, seq });
        if (from != null) p.from = from;
      }
      for (const [idx, conn, i, t0, tData, t1, ok] of m.timeline) {
        this.timeline[idx] = { conn, i, t0: conv(t0), tData: conv(tData), t1: conv(t1), ok };
      }
    }
    if (RUNNING.has(m.status)) this._sawRunning = true;
    else if (this._sawRunning && this._waiters.length) { const w = this._waiters; this._waiters = []; w.forEach((f) => f()); }
    this.onUpdate?.();
  }

  get doneCount() { let n = 0; for (const p of this.pieces) if (p?.state === 2) n++; return n; }
  speed() { return this._speed; }
  stats() { return this._stats; }
  sorted() {
    if (this._sortedLen !== this.pieces.length) {
      this._sorted = this.pieces.filter(Boolean).sort((a, b) => a.start - b.start);
      this._sortedLen = this.pieces.length;
    }
    return this._sorted;
  }

  /** Resolves when the job stops (paused, error, done, cancelled). Resumes it first if it is stopped. */
  async start() {
    const done = new Promise((r) => this._waiters.push(r));
    if (!RUNNING.has(this.serverStatus)) {
      this._sawRunning = false;
      await api(`jobs/${this.id}/resume`, {});
    } else this._sawRunning = true;
    return done;
  }

  pause() { api(`jobs/${this.id}/pause`, {}).catch((e) => this.onLog?.(e.message)); }
  async cancel() { await api(`jobs/${this.id}/cancel`, {}); this.close(); }
}

import { partName } from './storage.js';
import { filenameFromDisposition, filenameFromUrl, sanitizeFilename } from './parse.js';

export const PIECE = { PENDING: 0, ACTIVE: 1, DONE: 2, ERROR: 3 };
const MAX_PIECES = 4096;

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

function buildInit(req, extra = {}) {
  return { method: 'GET', headers: { ...req.headers, ...(extra.range ? { Range: extra.range } : {}) },
    credentials: 'omit', cache: 'no-store', signal: extra.signal };
}

async function rangeStatus(req, n, signal) {
  try {
    const r = await fetch(req.url, buildInit(req, { range: `bytes=${n}-${n}`, signal }));
    r.body?.cancel().catch(() => {});
    return r.status;
  } catch (e) {
    if (signal?.aborted) throw e;
    return 0; // e.g. a 416 without CORS headers shows up as a network error
  }
}

/** Size from a plain GET's Content-Length (a CORS-safelisted header). Body is cancelled unread. */
async function sizeFromContentLength(req, signal) {
  try {
    const r = await fetch(req.url, buildInit(req, { signal }));
    r.body?.cancel().catch(() => {});
    const n = Number(r.headers.get('content-length'));
    return r.ok && n > 0 ? n : null;
  } catch (e) { if (signal?.aborted) throw e; return null; }
}

/** Last resort: find the last readable byte by probing 1-byte ranges (doubling, then bisection). */
async function sizeByProbing(req, signal) {
  if (await rangeStatus(req, 0, signal) !== 206) return null;
  let lo = 0, hi = 1;
  while (hi < 2 ** 42 && await rangeStatus(req, hi, signal) === 206) { lo = hi; hi *= 2; }
  if (hi >= 2 ** 42) return null;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await rangeStatus(req, mid, signal) === 206) lo = mid; else hi = mid;
  }
  return lo + 1;
}

/** Ask the server for size, range support and filename. */
export async function probe(req, signal) {
  const res = await fetch(req.url, buildInit(req, { range: 'bytes=0-0', signal }));
  res.body?.cancel().catch(() => {});
  if (!res.ok) throw new Error(`Server answered ${res.status} ${res.statusText}`);
  const name = req.filename || filenameFromDisposition(res.headers.get('content-disposition')) || filenameFromUrl(res.url || req.url);
  const out = {
    size: null, ranges: false, finalUrl: res.url || req.url, sizeSource: 'unknown',
    type: res.headers.get('content-type') || 'application/octet-stream', name: sanitizeFilename(name),
  };
  if (res.status !== 206) {
    // Server ignored Range and sent the whole file: single connection, size from Content-Length if exposed.
    const len = Number(res.headers.get('content-length'));
    if (len > 0) { out.size = len; out.sizeSource = 'content-length'; }
    return out;
  }
  // A 206 proves range support, even if the total size is hidden by CORS.
  const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
  let size = m ? Number(m[1]) : null, source = 'content-range';
  if (size == null) { size = await sizeFromContentLength(req, signal); source = 'content-length'; }
  // Sanity check: last byte readable, byte after it not.
  if (size != null && !(await rangeStatus(req, size - 1, signal) === 206 && await rangeStatus(req, size, signal) !== 206)) size = null;
  if (size == null) { size = await sizeByProbing(req, signal); source = 'probing'; }
  if (size != null) Object.assign(out, { size, ranges: true, sizeSource: source });
  return out;
}

export function planPieces(size, ranges, pieceSize) {
  if (!ranges || !size) return [{ i: 0, start: 0, end: size ? size - 1 : null, size, got: 0, state: PIECE.PENDING, conn: -1 }];
  let ps = pieceSize;
  if (Math.ceil(size / ps) > MAX_PIECES) ps = Math.ceil(size / MAX_PIECES);
  const pieces = [];
  for (let s = 0, i = 0; s < size; s += ps, i++) {
    const e = Math.min(s + ps, size) - 1;
    pieces.push({ i, start: s, end: e, size: e - s + 1, got: 0, state: PIECE.PENDING, conn: -1 });
  }
  return pieces;
}

export class Downloader {
  constructor({ req, info, storage, connections = 8, pieceSize = 4 << 20, retries = 5, onUpdate, onLog }) {
    Object.assign(this, { req, info, storage, connections, retries, onUpdate, onLog });
    this.pieces = planPieces(info.size, info.ranges, pieceSize);
    this.downloaded = 0;      // bytes in finished pieces + in-flight bytes
    this.samples = [];        // [time, bytes] for speed
    this.status = 'idle';     // idle | downloading | paused | merging | done | error
    this.error = null;
    this.merge = { done: 0, total: 0 };
    this.timeline = [];       // {conn, i, t0, t1, ok} one entry per attempt, for the timeline view
    this.connBytes = new Array(connections).fill(0);
    this.tEnd = null;
  }

  get doneCount() { return this.pieces.filter((p) => p.state === PIECE.DONE).length; }

  speed() {
    const now = performance.now();
    this.samples = this.samples.filter(([t]) => now - t < 3000);
    if (this.samples.length < 2) return 0;
    const [t0, b0] = this.samples[0];
    const [t1, b1] = this.samples[this.samples.length - 1];
    return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  }

  #tick(delta = 0) {
    this.downloaded += delta;
    if (delta) this.samples.push([performance.now(), this.downloaded]);
    this.onUpdate?.();
  }

  async start() {
    if (this.status === 'downloading') return;
    this.abort = new AbortController();
    this.status = 'downloading';
    this.tEnd = null;
    this.error = null;
    this.samples = [];
    const single = this.pieces.length === 1 && !this.info.ranges;

    // Resume: parts already on disk with the right size count as done.
    for (const p of this.pieces) {
      if (p.state === PIECE.DONE) continue;
      p.got = 0; p.state = PIECE.PENDING;
      if (!single && await this.storage.hasPart(partName(p.i), p.size) !== null) {
        p.state = PIECE.DONE; p.got = p.size;
      }
    }
    this.downloaded = this.pieces.reduce((n, p) => n + (p.state === PIECE.DONE ? p.size : 0), 0);
    this.#tick();

    const queue = this.pieces.filter((p) => p.state === PIECE.PENDING);
    const n = Math.min(this.connections, queue.length);
    const failures = [];
    await Promise.all(Array.from({ length: n }, async (_, c) => {
      while (queue.length && !this.abort.signal.aborted && !failures.length) {
        const p = queue.shift();
        try { await this.#fetchPiece(p, c); }
        catch (e) {
          if (this.abort.signal.aborted) return;
          p.state = PIECE.ERROR; failures.push(e);
        }
      }
    }));

    this.tEnd = performance.now();
    if (this.abort.signal.aborted) { this.status = 'paused'; this.#tick(); return; }
    if (failures.length) { this.status = 'error'; this.error = failures[0].message; this.#tick(); return; }

    try {
      this.status = 'merging';
      this.merge = { done: 0, total: this.pieces.length };
      this.#tick();
      const names = this.pieces.map((p) => partName(p.i));
      const r = await this.storage.finish(this.info.name, names, {
        keepParts: this.keepParts,
        onProgress: (d, t) => { this.merge = { done: d, total: t }; this.#tick(); },
      });
      this.savedTo = r.where;
      this.status = 'done';
    } catch (e) {
      this.status = 'error'; this.error = `Merge failed: ${e.message}`;
    }
    this.#tick();
  }

  pause() { this.abort?.abort(); }

  async cancel() {
    this.pause();
    await this.storage.cleanup();
    this.status = 'idle';
    this.#tick();
  }

  async #fetchPiece(p, conn) {
    for (let attempt = 0; ; attempt++) {
      p.state = PIECE.ACTIVE; p.conn = conn;
      this.#tick(-p.got); p.got = 0;
      const tl = { conn, i: p.i, t0: performance.now(), t1: null, ok: false };
      this.timeline.push(tl);
      let w;
      try {
        const range = this.info.ranges ? `bytes=${p.start}-${p.end}` : null;
        const res = await fetch(this.req.url, buildInit(this.req, { range, signal: this.abort.signal }));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (range && res.status !== 206) throw new Error('Server ignored the Range request');
        w = await this.storage.writePart(partName(p.i));
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await w.write(value);
          p.got += value.byteLength;
          this.connBytes[conn] += value.byteLength;
          this.#tick(value.byteLength);
        }
        if (p.size != null && p.got !== p.size) throw new Error(`Short read: ${p.got}/${p.size} bytes`);
        await w.close();
        p.state = PIECE.DONE; p.size ??= p.got;
        tl.t1 = p.doneAt = performance.now(); tl.ok = true;
        this.#tick();
        return;
      } catch (e) {
        tl.t1 = performance.now();
        if (w) await w.abort();
        if (this.abort.signal.aborted) { this.#tick(-p.got); p.got = 0; p.state = PIECE.PENDING; throw e; }
        this.#tick(-p.got); p.got = 0; p.state = PIECE.ERROR;
        this.onLog?.(`piece ${p.i + 1}: ${e.message} (attempt ${attempt + 1}/${this.retries + 1})`);
        if (attempt >= this.retries) throw e;
        this.#tick();
        await sleep(Math.min(500 * 2 ** attempt, 8000), this.abort.signal);
      }
    }
  }
}

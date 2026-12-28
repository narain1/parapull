import { partName } from './storage.js';
import { processSegment } from './hls.js';
import { filenameFromDisposition, filenameFromUrl, sanitizeFilename } from './parse.js';

// CONNECTING = request sent, no byte received yet (queued by the browser, or the server is slow to answer).
export const PIECE = { PENDING: 0, ACTIVE: 1, DONE: 2, ERROR: 3, CONNECTING: 4 };
const MAX_PIECES = 4096;
const STALL_MS = 20_000;     // abort and retry a request that stops delivering bytes for this long
const MIN_SPLIT = 512 << 10; // aria2-style: never split a piece into halves smaller than this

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
  if (size != null && source === 'content-length' && !(await rangeStatus(req, size - 1, signal) === 206 && await rangeStatus(req, size, signal) !== 206)) size = null;
  if (size == null) { size = await sizeByProbing(req, signal); source = 'probing'; }
  if (size != null) Object.assign(out, { size, ranges: true, sizeSource: source });
  out.protocol = protocolOf(out.finalUrl);
  return out;
}

/** 'h2' / 'h3' / 'http/1.1', or '' when the browser hides it (cross-origin without Timing-Allow-Origin). */
function protocolOf(url) {
  try {
    const e = performance.getEntriesByName(url, 'resource');
    return e.length ? e[e.length - 1].nextHopProtocol || '' : '';
  } catch { return ''; }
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
  // plan (HLS): { pieces, outputs: [{ name, pieces: [i...] }] }. Each piece has its own url / byte range / key.
  constructor({ req, info, storage, plan = null, connections = 8, stallMs = STALL_MS, pieceSize = 4 << 20, retries = 5, onUpdate, onLog }) {
    Object.assign(this, { req, info, storage, connections, retries, stallMs, onUpdate, onLog });
    this.hls = !!plan;
    this.pieces = plan ? plan.pieces : planPieces(info.size, info.ranges, pieceSize);
    this.outputs = plan ? plan.outputs : null;
    this.cellSize = plan ? null : this.pieces[0]?.size || 1; // byte span of one grid cell; stays fixed when pieces split
    this.splits = 0;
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
      const have = single ? null : await this.storage.hasPart(partName(p.i), p.size);
      if (have !== null) { p.state = PIECE.DONE; p.size = p.got = have; }
    }
    this.downloaded = this.pieces.reduce((n, p) => n + (p.state === PIECE.DONE ? p.size : 0), 0);
    this.#tick();

    const queue = this.pieces.filter((p) => p.state === PIECE.PENDING);
    const n = this.info.ranges || this.hls ? this.connections : 1;
    const failures = [];
    await Promise.all(Array.from({ length: n }, async (_, c) => {
      while (!this.abort.signal.aborted && !failures.length) {
        // Queue empty: take the second half of the slowest-to-finish piece instead of idling.
        let p = queue.shift() ?? this.#steal();
        if (!p) {
          // Nothing to steal right now; keep checking while other pieces are still in flight.
          const busy = this.pieces.some((x) => x.state === PIECE.ACTIVE || x.state === PIECE.CONNECTING || x.state === PIECE.ERROR);
          if (!busy || !this.info.ranges) break;
          try { await sleep(400, this.abort.signal); } catch { break; }
          continue;
        }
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
      const outs = this.outputs ?? [{ name: this.info.name, pieces: this.sorted().map((p) => p.i) }];
      if (this.finalize) { // e.g. remux with ffmpeg.wasm; parts are handed over as disk-backed Blobs
        this.merge = { done: 0, total: 100, label: 'muxing' }; this.#tick();
        const blobs = await Promise.all(outs.map((o) => this.storage.partsBlob(o.pieces.map(partName))));
        const r = await this.finalize(blobs, outs, (frac) => { this.merge = { done: Math.round(frac * 100), total: 100, label: 'muxing' }; this.#tick(); });
        if (!this.keepParts) await this.storage.cleanup();
        this.savedTo = r.where;
        this.status = 'done';
        this.#tick();
        return;
      }
      const where = [];
      let base = 0;
      for (const [k, o] of outs.entries()) {
        const r = await this.storage.finish(o.name, o.pieces.map(partName), {
          keepParts: this.keepParts, cleanup: k === outs.length - 1,
          onProgress: (d) => { this.merge = { done: base + d, total: this.pieces.length }; this.#tick(); },
        });
        base += o.pieces.length;
        where.push(r.where);
      }
      this.savedTo = where.join(' and ');
      this.status = 'done';
    } catch (e) {
      this.status = 'error'; this.error = `Merge failed: ${e.message}`;
    }
    this.#tick();
  }

  /**
   * Speedup estimate. wall = time with at least one request open (pauses excluded).
   * One connection would make the same requests back to back, paying each transfer plus a
   * first-byte delay. The median delay is used, because waits caused by our own parallel
   * requests queueing at the server would not happen on a single connection.
   */
  stats(now = performance.now()) {
    const bytes = this.connBytes.reduce((a, b) => a + b, 0);
    let recv = 0, wall = 0, curS = -1, curE = -1;
    const waits = [];
    for (const e of this.timeline) {
      const end = e.t1 ?? now;
      if (e.tData != null) { recv += end - e.tData; waits.push(e.tData - e.t0); }
      if (e.t0 > curE) { wall += curE - curS; curS = e.t0; curE = end; } else curE = Math.max(curE, end);
    }
    wall += curE - curS;
    waits.sort((x, y) => x - y);
    const latency = waits.length ? waits[waits.length >> 1] : 0;
    const single = recv + latency * waits.length;
    return { bytes, wall, recv, latency, requests: waits.length, single,
      avg: wall > 0 ? (bytes * 1000) / wall : 0,
      perConn: single > 0 ? (bytes * 1000) / single : 0, speedup: wall > 0 ? single / wall : 0 };
  }

  /** Pieces ordered by byte offset (split pieces are appended to this.pieces). */
  sorted() {
    if (this._sortedLen !== this.pieces.length) {
      this._sorted = [...this.pieces].sort((a, b) => a.start - b.start);
      this._sortedLen = this.pieces.length;
    }
    return this._sorted;
  }

  #steal() {
    if (!this.info.ranges) return null;
    let best = null, bestLeft = 2 * MIN_SPLIT;
    for (const p of this.pieces) {
      if (p.state !== PIECE.ACTIVE) continue;
      const left = p.size - p.got;
      if (left >= bestLeft) { best = p; bestLeft = left; }
    }
    if (!best) return null;
    const mid = best.start + best.got + Math.floor(bestLeft / 2);
    const tail = { i: this.pieces.length, start: mid, end: best.end, size: best.end - mid + 1, got: 0,
      state: PIECE.PENDING, conn: -1, from: best.i };
    best.end = mid - 1; best.size = mid - best.start; // the running request stops once it reaches the new end
    this.pieces.push(tail);
    this.splits++;
    return tail;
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
      p.state = PIECE.CONNECTING; p.conn = conn;
      this.#tick(-p.got); p.got = 0;
      const tl = { conn, i: p.i, t0: performance.now(), tData: null, t1: null, ok: false };
      this.timeline.push(tl);
      let w, stalled = false, lastData = performance.now();
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      this.abort.signal.addEventListener('abort', onAbort, { once: true });
      // Watchdog: only once data has started (waiting for headers is bounded by the browser's own timeout).
      const dog = setInterval(() => {
        if (p.state === PIECE.ACTIVE && performance.now() - lastData > this.stallMs) { stalled = true; ctl.abort(); }
      }, 1000);
      try {
        const range = p.range ? `bytes=${p.range.start}-${p.range.end}` : !this.hls && this.info.ranges ? `bytes=${p.start}-${p.end}` : null;
        const res = await fetch(p.url ?? this.req.url, buildInit(this.req, { range, signal: ctl.signal }));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (range && res.status !== 206) throw new Error('Server ignored the Range request');
        if (p.size == null) p.expect = Number(res.headers.get('content-length')) || null;
        w = await this.storage.writePart(partName(p.i));
        const enc = this.hls ? [] : null; // HLS segments are buffered whole: PNG unwrap + AES-128 decrypt
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          lastData = performance.now();
          if (p.state === PIECE.CONNECTING) { p.state = PIECE.ACTIVE; tl.tData = lastData; }
          // p.size can shrink while we read (another connection stole the tail).
          const chunk = p.size != null && p.got + value.byteLength > p.size ? value.subarray(0, p.size - p.got) : value;
          if (chunk.byteLength) { if (enc) enc.push(chunk); else await w.write(chunk); }
          p.got += chunk.byteLength;
          this.connBytes[conn] += chunk.byteLength;
          this.#tick(chunk.byteLength);
          if (p.size != null && p.got >= p.size) { reader.cancel().catch(() => {}); break; }
        }
        if (p.size != null && p.got !== p.size) throw new Error(`Short read: ${p.got}/${p.size} bytes`);
        if (enc) await w.write(await processSegment(new Uint8Array(await new Blob(enc).arrayBuffer()), p, this.req.headers, ctl.signal));
        await w.close();
        p.state = PIECE.DONE; p.size ??= p.got;
        tl.t1 = p.doneAt = performance.now(); tl.ok = true;
        this.#tick();
        return;
      } catch (e) {
        if (stalled) e = new Error(`no data for ${Math.round(this.stallMs / 1000)}s`);
        tl.t1 = performance.now();
        if (w) await w.abort();
        if (this.abort.signal.aborted) { this.#tick(-p.got); p.got = 0; p.state = PIECE.PENDING; throw e; }
        this.#tick(-p.got); p.got = 0; p.state = PIECE.ERROR;
        this.onLog?.(`piece ${p.i + 1}: ${e.message} (attempt ${attempt + 1}/${this.retries + 1})`);
        if (attempt >= this.retries) throw e;
        this.#tick();
        await sleep(Math.min(500 * 2 ** attempt, 8000), this.abort.signal);
      } finally {
        clearInterval(dog);
        this.abort.signal.removeEventListener('abort', onAbort);
      }
    }
  }
}

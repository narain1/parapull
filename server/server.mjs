#!/usr/bin/env node
// Parapull server: the same downloader engine as the web app, run on the NAS. A server has no
// CORS and no forbidden headers, so curl requests work as pasted. The web UI (same files as the
// GitHub Pages site) detects /api/health and drives jobs here, watching them over SSE.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Downloader, probe } from '../js/downloader.js';
import { loadMedia, planHls, fetchResource, fetchText, processSegment } from '../js/hls.js';
import { probeMedia, isPng } from '../js/probe.js';
import { sanitizeFilename } from '../js/parse.js';
import { NodeStorage } from './storage-node.js';
import { muxToMp4 } from './ffmpeg.js';

const PORT = Number(process.env.PORT) || 8790;
const HOST = process.env.LISTEN_HOST || '0.0.0.0';
const ROOT = path.resolve(process.env.DOWNLOAD_DIR || '/downloads');
const DISPLAY_ROOT = process.env.DISPLAY_ROOT || ROOT; // e.g. the NAS path the volume is mounted from
const WEB = path.resolve(process.env.WEB_DIR || fileURLToPath(new URL('..', import.meta.url)));
const PASSWORD = process.env.PARAPULL_PASSWORD || '';
const STATE_DIR = path.join(ROOT, '.parapull');
const STATE_FILE = path.join(STATE_DIR, 'jobs.json');
const VERSION = process.env.PARAPULL_VERSION || 'dev';

const jobs = new Map();
const now = () => performance.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ------------------------------------------------------------------ paths
function safeSubdir(sub) {
  return String(sub || '').split(/[\\/]+/).map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..')
    .map(sanitizeFilename).join('/');
}
function inRoot(p) {
  const r = path.resolve(ROOT, p);
  return r === ROOT || r.startsWith(ROOT + path.sep) ? r : null;
}
const rel = (p) => path.relative(ROOT, p);

/** "name.mp4" -> "name (1).mp4" if a file, its parts folder, or another job already uses the name. */
function uniqueName(dir, name) {
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  const taken = (n) => fs.existsSync(path.join(dir, n)) || fs.existsSync(path.join(dir, `${n}.parts`)) ||
    [...jobs.values()].some((j) => j.dir === dir && j.name === n && !['cancelled'].includes(j.status));
  if (!taken(name)) return name;
  for (let i = 1; ; i++) { const n = `${stem} (${i})${ext}`; if (!taken(n)) return n; }
}

// ------------------------------------------------------------------ jobs
class Job {
  constructor(spec, saved = {}) {
    this.id = saved.id ?? crypto.randomUUID();
    this.spec = spec;
    this.createdAt = saved.createdAt ?? Date.now();
    this.dir = saved.dir ?? path.join(ROOT, safeSubdir(spec.subdir));
    this.name = saved.name ?? uniqueName(this.dir, sanitizeFilename(spec.name || 'download'));
    this.status = saved.status ?? 'queued';
    this.error = saved.error ?? null;
    this.files = saved.files ?? [];
    this.note = saved.note ?? null;
    this.finishedStats = saved.finishedStats ?? null;
    this.dl = null;
    this.peak = saved.peak ?? 0;
    this.history = [];
  }

  toJSON() {
    const { id, spec, createdAt, dir, name, status, error, files, note, peak, finishedStats } = this;
    return { id, spec, createdAt, dir, name, status, error, files, note, peak, finishedStats };
  }

  summary() {
    const dl = this.dl;
    const total = this.spec.info?.size ?? this.spec.display?.hls?.estimate ?? null;
    return {
      id: this.id, name: this.name, dir: rel(this.dir), status: this.status, error: this.error, note: this.note,
      createdAt: this.createdAt, files: this.files, total,
      downloaded: dl ? dl.downloaded : this.finishedStats?.bytes ?? 0,
      done: dl ? dl.doneCount : null, pieces: dl ? dl.pieces.length : null,
      speed: dl && dl.status === 'downloading' ? dl.speed() : 0,
    };
  }

  async build() {
    const { spec } = this;
    await fsp.mkdir(this.dir, { recursive: true });
    const storage = await NodeStorage.create(this.dir, this.name);
    const common = { req: spec.req, storage, connections: clamp(spec.connections, 1, 32, 8),
      retries: clamp(spec.retries, 0, 20, 5), onLog: (m) => this.logLine(m) };
    let dl;
    if (spec.kind === 'hls') {
      const h = spec.hls;
      const video = await loadMedia(h.videoUrl, spec.req.headers);
      const audio = h.audioUrl ? await loadMedia(h.audioUrl, spec.req.headers) : null;
      if (video.live) throw new Error('This is a live stream (no #EXT-X-ENDLIST).');
      const stem = this.name.replace(/\.[a-z0-9]{1,5}$/i, '');
      const tracks = [{ media: video, name: h.outmode === 'raw' ? `${stem}.${h.containers[0]}` : this.name }];
      if (audio) tracks.push({ media: audio, name: `${stem}.audio.${h.containers[1]}` });
      if (h.outmode === 'raw' && !audio) tracks[0].name = this.name;
      dl = new Downloader({ ...common, info: { size: null, ranges: false, name: this.name }, plan: planHls(tracks) });
      if (h.outmode === 'mp4') {
        dl.finalize = async (paths, _outs, progress) => {
          const out = path.join(this.dir, this.name);
          await muxToMp4(paths, out, { duration: video.duration, onProgress: progress });
          return { where: out };
        };
        this.files = [this.name];
      } else this.files = tracks.map((t) => t.name);
    } else {
      dl = new Downloader({ ...common, info: { ...spec.info, name: this.name }, pieceSize: spec.pieceSize || 4 << 20 });
      this.files = [this.name];
    }
    dl.keepParts = !!spec.keepParts;
    this.dl = dl;
  }

  logLine(m) {
    this.logs = [...(this.logs ?? []), `${new Date().toLocaleTimeString()}  ${m}`].slice(-200);
  }

  async start() {
    if (this.status === 'downloading' || this.status === 'building') return;
    this.status = 'building'; this.error = null; this.note = null; save();
    try {
      if (!this.dl) await this.build();
    } catch (e) {
      this.status = 'error'; this.error = e.message; save(); return;
    }
    this.status = 'downloading'; save();
    await this.dl.start();
    const st = this.dl.status;
    this.status = st === 'done' ? 'done' : st === 'error' ? 'error' : this.status === 'cancelled' ? 'cancelled' : 'paused';
    this.error = this.dl.error;
    if (st === 'done') {
      this.finishedStats = this.dl.stats(this.dl.tEnd);
      log(`job ${this.id} done: ${this.files.join(', ')}`);
    }
    save();
  }

  pause() { this.dl?.pause(); }

  async cancel() {
    this.status = 'cancelled';
    if (this.dl) await this.dl.cancel();
    else await fsp.rm(path.join(this.dir, `${this.name}.parts`), { recursive: true, force: true });
    save();
  }
}

const clamp = (v, lo, hi, d) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(STATE_DIR, { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      // Request headers can contain cookies/tokens: keep the state file private.
      await fsp.writeFile(tmp, JSON.stringify([...jobs.values()], null, 1), { mode: 0o600 });
      await fsp.rename(tmp, STATE_FILE);
    } catch (e) { log('could not save state:', e.message); }
  }, 300);
}

async function load() {
  try {
    for (const s of JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'))) {
      if (['downloading', 'building', 'merging', 'queued'].includes(s.status)) {
        s.status = 'paused'; s.note = 'Interrupted by a restart. Resume continues from the saved parts.';
      }
      jobs.set(s.id, new Job(s.spec, s));
    }
  } catch (e) { if (e.code !== 'ENOENT') log('could not load state:', e.message); }
}

// Peak speed sampling for running jobs.
setInterval(() => {
  for (const j of jobs.values()) if (j.dl?.status === 'downloading') j.peak = Math.max(j.peak, j.dl.speed());
}, 500).unref();

// ------------------------------------------------------------------ SSE snapshots
// The first message carries every piece; later ones only pieces and timeline entries that changed.
function snapshot(job, client) {
  const dl = job.dl, t = now();
  const msg = { t, status: job.status, error: job.error, note: job.note, name: job.name, files: job.files,
    peak: job.peak, logs: job.logs?.slice(client.logIdx ?? 0) ?? [] };
  client.logIdx = job.logs?.length ?? 0;
  if (!dl) { msg.empty = true; if (job.finishedStats) msg.stats = job.finishedStats; return msg; }
  if (client.dl !== dl) { client.dl = dl; client.last = new Map(); client.tl = 0; client.open = new Set(); msg.reset = true; }
  Object.assign(msg, {
    dlStatus: dl.status, downloaded: dl.downloaded, speed: dl.status === 'downloading' ? dl.speed() : 0,
    merge: dl.merge, splits: dl.splits, connections: dl.connections, cellSize: dl.cellSize, hls: dl.hls,
    tEnd: dl.tEnd, connBytes: dl.connBytes, stats: dl.stats(dl.status === 'downloading' ? t : dl.tEnd ?? t),
    count: dl.pieces.length,
  });
  const pieces = [];
  for (const p of dl.pieces) {
    const key = `${p.state}|${p.got}|${p.size}|${p.conn}|${p.end}|${p.expect}`;
    if (client.last.get(p.i) === key) continue;
    client.last.set(p.i, key);
    pieces.push([p.i, p.state, p.got, p.size, p.conn, p.start, p.end, p.doneAt ?? null, p.expect ?? null,
      p.duration ?? 0, p.kind ?? null, p.seq ?? null, p.from ?? null]);
  }
  msg.pieces = pieces;
  const tl = [];
  const idx = new Set([...client.open]);
  for (let i = client.tl; i < dl.timeline.length; i++) idx.add(i);
  client.open = new Set();
  for (const i of [...idx].sort((a, b) => a - b)) {
    const e = dl.timeline[i];
    tl.push([i, e.conn, e.i, e.t0, e.tData, e.t1, e.ok]);
    if (e.t1 == null) client.open.add(i);
  }
  client.tl = dl.timeline.length;
  msg.timeline = tl;
  return msg;
}

function sse(req, res, job) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const client = {};
  const send = () => res.write(`data: ${JSON.stringify(snapshot(job, client))}\n\n`);
  send();
  const iv = setInterval(send, 250);
  req.on('close', () => clearInterval(iv));
}

// ------------------------------------------------------------------ HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4', '.ts': 'video/mp2t', '.aac': 'audio/aac', '.mp3': 'audio/mpeg' };

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };

async function body(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 4 << 20) throw new Error('request body too large'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function serveFile(req, res, file, { download = false, cache = 'no-cache' } = {}) {
  let st;
  try { st = await fsp.stat(file); } catch { return json(res, 404, { error: 'not found' }); }
  if (!st.isFile()) return json(res, 404, { error: 'not found' });
  const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let a = m[1] ? Number(m[1]) : st.size - Number(m[2]), b = m[1] && m[2] ? Number(m[2]) : st.size - 1;
    if (a >= st.size || a > b) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    b = Math.min(b, st.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${a}-${b}/${st.size}`, 'Content-Length': b - a + 1 });
    return fs.createReadStream(file, { start: a, end: b }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

const routes = [
  ['GET', /^\/api\/health$/, (req, res) => json(res, 200, { server: true, version: VERSION, root: DISPLAY_ROOT })],

  ['POST', /^\/api\/probe-file$/, async (req, res) => {
    const { req: r } = await body(req);
    const info = await probe(r);
    info.protocol = 'server';
    json(res, 200, info);
  }],

  ['POST', /^\/api\/playlist$/, async (req, res) => {
    const { url, headers } = await body(req);
    json(res, 200, await fetchText(url, headers));
  }],

  // Fetch the init + first segment, strip PNG wrappers, decrypt, and identify the real format.
  ['POST', /^\/api\/probe-track$/, async (req, res) => {
    const { first, headers } = await body(req);
    let init = null;
    if (first.map) init = await processSegment(await fetchResource(first.map.uri, first.map.range, headers), { key: first.map.key, seq: 0, url: first.map.uri }, headers);
    const raw = await fetchResource(first.uri, first.range, headers);
    const seg = await processSegment(raw, { key: first.key, seq: first.seq, url: first.uri }, headers);
    const r = probeMedia(seg, init);
    r.wrapped ||= isPng(raw);
    r.head = [...seg.slice(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
    json(res, 200, r);
  }],

  ['GET', /^\/api\/jobs$/, (req, res) => json(res, 200, [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map((j) => j.summary()))],

  ['POST', /^\/api\/jobs$/, async (req, res) => {
    const spec = await body(req);
    if (!spec.req?.url || !/^https?:\/\//i.test(spec.req.url)) return json(res, 400, { error: 'missing or invalid URL' });
    const job = new Job(spec);
    jobs.set(job.id, job); save();
    log(`job ${job.id} created: ${spec.req.url} -> ${path.join(job.dir, job.name)}`);
    job.start();
    json(res, 201, { id: job.id, name: job.name, dir: rel(job.dir) });
  }],

  ['GET', /^\/api\/jobs\/([\w-]+)$/, (req, res, id) => {
    const j = jobs.get(id); if (!j) return json(res, 404, { error: 'no such job' });
    json(res, 200, { ...j.summary(), display: j.spec.display ?? null, kind: j.spec.kind, keepParts: !!j.spec.keepParts });
  }],

  ['GET', /^\/api\/jobs\/([\w-]+)\/events$/, (req, res, id) => {
    const j = jobs.get(id); if (!j) return json(res, 404, { error: 'no such job' });
    sse(req, res, j);
  }],

  ['POST', /^\/api\/jobs\/([\w-]+)\/(pause|resume|cancel)$/, async (req, res, id, action) => {
    const j = jobs.get(id); if (!j) return json(res, 404, { error: 'no such job' });
    if (action === 'pause') j.pause();
    else if (action === 'resume') { if (['paused', 'error'].includes(j.status)) j.start(); }
    else await j.cancel();
    json(res, 200, j.summary());
  }],

  ['DELETE', /^\/api\/jobs\/([\w-]+)$/, (req, res, id) => {
    const j = jobs.get(id); if (!j) return json(res, 404, { error: 'no such job' });
    if (['downloading', 'building'].includes(j.status)) return json(res, 409, { error: 'pause or cancel the job first' });
    jobs.delete(id); save();
    json(res, 200, { ok: true });
  }],

  ['GET', /^\/files\/(.+)$/, (req, res, p) => {
    const f = inRoot(decodeURIComponent(p));
    if (!f || rel(f).split(path.sep)[0] === '.parapull') return json(res, 404, { error: 'not found' });
    serveFile(req, res, f, { download: true });
  }],
];

const server = http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Parapull"' });
      return res.end('authentication required');
    }
    const url = new URL(req.url, 'http://x');
    for (const [method, re, fn] of routes) {
      const m = re.exec(url.pathname);
      if (m && (req.method === method || (method === 'GET' && req.method === 'HEAD'))) return await fn(req, res, ...m.slice(1));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    // Static web UI: index.html, style.css and js/** only.
    const p = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    if (!/^(index\.html|style\.css|js\/[\w./-]+\.m?js)$/.test(p) || p.includes('..')) return json(res, 404, { error: 'not found' });
    return serveFile(req, res, path.join(WEB, p));
  } catch (e) {
    log(`${req.method} ${req.url}: ${e.message}`);
    if (!res.headersSent) json(res, 502, { error: e.message });
    else res.end();
  }
});

await fsp.mkdir(STATE_DIR, { recursive: true });
await load();
server.listen(PORT, HOST, () => log(`Parapull server ${VERSION} on http://${HOST}:${PORT}, saving to ${ROOT} (${DISPLAY_ROOT})${PASSWORD ? ', password required' : ''}`));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`${sig}: pausing jobs`);
    for (const j of jobs.values()) {
      if (['downloading', 'building', 'queued'].includes(j.status)) {
        j.pause(); j.status = 'paused'; j.note = 'Paused when the server stopped. Resume continues from the saved parts.';
      }
    }
    clearTimeout(saveTimer);
    try { fs.writeFileSync(STATE_FILE, JSON.stringify([...jobs.values()], null, 1), { mode: 0o600 }); } catch { /* ignore */ }
    server.close(); setTimeout(() => process.exit(0), 500).unref();
  });
}

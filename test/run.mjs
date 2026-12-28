import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { parseInput } from '../js/parse.js';
import { probe, Downloader } from '../js/downloader.js';

// --- parser ---
let r = parseInput(`curl -L -sS 'https://x.io/a%20b.zip?t=1' \\
  -H "Authorization: Bearer abc" -H 'User-Agent: x' -u me:pw -o out.zip`);
assert.equal(r.url, 'https://x.io/a%20b.zip?t=1');
assert.equal(r.headers.Authorization, 'Basic bWU6cHc=');
assert.equal(r.filename, 'out.zip');
assert.ok(r.warnings.some((w) => /User-Agent/.test(w)));
r = parseInput('wget --header="X-Token: 1" https://x.io/f.bin');
assert.equal(r.headers['X-Token'], '1');
assert.equal(parseInput('  https://x.io/f  ').url, 'https://x.io/f');
assert.throws(() => parseInput('ftp://x'));
assert.throws(() => parseInput('curl'));

// --- engine against a range server ---
const data = crypto.randomBytes(5_000_003);
let failOnce = true;
const srv = http.createServer((q, s) => {
  const mode = q.url.slice(1); // '' | 'hidecr' (Content-Range hidden) | 'hideall' (also no Content-Length)
  s.setHeader('Access-Control-Allow-Origin', '*');
  s.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Content-Disposition');
  s.setHeader('Content-Disposition', 'attachment; filename="my file.bin"');
  const m = /bytes=(\d+)-(\d+)/.exec(q.headers.range || '');
  if (!m) { s.writeHead(200, mode === 'hideall' ? {} : { 'Content-Length': data.length }); return s.end(data); }
  const a = +m[1], b = Math.min(+m[2], data.length - 1);
  if (a >= data.length) { s.writeHead(416); return s.end(); }
  if (a === 1_048_576 && failOnce) { failOnce = false; s.destroy(); return; }
  s.writeHead(206, { ...(mode ? {} : { 'Content-Range': `bytes ${a}-${b}/${data.length}` }), 'Content-Length': b - a + 1 });
  s.end(data.subarray(a, b + 1));
});
await new Promise((res) => srv.listen(0, res));
const url = `http://127.0.0.1:${srv.address().port}/`;

class MemStorage {
  parts = new Map(); label = 'mem';
  async hasPart(n, size) { return this.parts.get(n)?.length === size ? size : null; }
  async writePart(n) {
    const c = [];
    return { write: async (b) => { c.push(Buffer.from(b)); }, close: async () => { this.parts.set(n, Buffer.concat(c)); }, abort: async () => {} };
  }
  async finish(name, names) { this.out = Buffer.concat(names.map((n) => this.parts.get(n))); this.name = name; return { where: 'mem' }; }
  async cleanup() { this.parts.clear(); }
}

const req = { url, headers: {}, warnings: [] };
const info = await probe(req);
assert.equal(info.size, data.length);
assert.equal(info.ranges, true);
assert.equal(info.name, 'my file.bin');

const st = new MemStorage();
const dl = new Downloader({ req, info, storage: st, connections: 4, pieceSize: 1 << 20, retries: 2 });
await dl.start();
assert.equal(dl.status, 'done', dl.error);
assert.ok(st.out.equals(data), 'merged bytes differ');
assert.equal(dl.pieces.length, 5);
assert.equal(dl.downloaded, data.length);

// resume: pre-existing parts are skipped
const st2 = new MemStorage();
st2.parts.set('part-000000', data.subarray(0, 1 << 20));
const dl2 = new Downloader({ req, info, storage: st2, connections: 2, pieceSize: 1 << 20 });
await dl2.start();
assert.equal(dl2.status, 'done', dl2.error);
assert.ok(st2.out.equals(data));

// size hidden by CORS: must still be found and still parallelize
for (const mode of ['hidecr', 'hideall']) {
  const r2 = { url: `${url}${mode}`, headers: {}, warnings: [] };
  const i2 = await probe(r2);
  assert.equal(i2.size, data.length, mode);
  assert.equal(i2.ranges, true, mode);
  const s3 = new MemStorage();
  const d3 = new Downloader({ req: r2, info: i2, storage: s3, connections: 4, pieceSize: 1 << 20 });
  await d3.start();
  assert.equal(d3.status, 'done', d3.error);
  assert.ok(s3.out.equals(data), mode);
  assert.equal(d3.pieces.length, 5, mode);
  console.log(mode, 'via', i2.sizeSource);
}

// end-game splitting: one range trickles; idle connections must take over its tail
const slow = http.createServer((q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*');
  const m = /bytes=(\d+)-(\d+)/.exec(q.headers.range || '');
  if (!m) { s.writeHead(200, { 'Content-Length': data.length }); return s.end(); }
  const a = +m[1], b = Math.min(+m[2], data.length - 1);
  if (a >= data.length) { s.writeHead(416); return s.end(); }
  s.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
  const body = data.subarray(a, b + 1);
  if (a !== 0 || b === 0) return s.end(body);
  let o = 0; // piece 1 at 64 KiB per 50 ms
  const iv = setInterval(() => { if (o >= body.length || s.destroyed) { clearInterval(iv); return s.end(); } s.write(body.subarray(o, o + 65536)); o += 65536; }, 50);
  s.on('close', () => clearInterval(iv));
});
await new Promise((res) => slow.listen(0, res));
{
  const r4 = { url: `http://127.0.0.1:${slow.address().port}/`, headers: {}, warnings: [] };
  const i4 = await probe(r4);
  const s4 = new MemStorage();
  const d4 = new Downloader({ req: r4, info: i4, storage: s4, connections: 4, pieceSize: 4 << 20 });
  const t0 = Date.now();
  await d4.start();
  assert.equal(d4.status, 'done', d4.error);
  assert.ok(s4.out.equals(data), 'split merge differs');
  assert.ok(d4.splits > 0, 'no splits happened');
  console.log(`split test: ${d4.splits} splits, ${d4.pieces.length} pieces, ${Date.now() - t0} ms`);
}
slow.close();

// stall watchdog: one response sends half its bytes then hangs; it must be aborted and retried
let hung = false;
const hang = http.createServer((q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*');
  const m = /bytes=(\d+)-(\d+)/.exec(q.headers.range || '');
  if (!m) { s.writeHead(200, { 'Content-Length': data.length }); return s.end(); }
  const a = +m[1], b = Math.min(+m[2], data.length - 1);
  if (a >= data.length) { s.writeHead(416); return s.end(); }
  s.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
  if (a === 2 << 20 && !hung) { hung = true; s.write(data.subarray(a, a + 300000)); return; }
  s.end(data.subarray(a, b + 1));
});
await new Promise((res) => hang.listen(0, res));
{
  const r5 = { url: `http://127.0.0.1:${hang.address().port}/`, headers: {}, warnings: [] };
  const i5 = await probe(r5);
  const s5 = new MemStorage();
  const logs = [];
  const d5 = new Downloader({ req: r5, info: i5, storage: s5, connections: 2, pieceSize: 1 << 20, stallMs: 1500, onLog: (m) => logs.push(m) });
  await d5.start();
  assert.equal(d5.status, 'done', d5.error);
  assert.ok(s5.out.equals(data), 'stall merge differs');
  assert.ok(hung && (logs.some((l) => /no data/.test(l)) || d5.splits > 0), 'stall not handled');
  console.log('stall test:', logs.join('; ') || `${d5.splits} splits`);
}
hang.closeAllConnections(); hang.close();

srv.close();
console.log('all tests passed');

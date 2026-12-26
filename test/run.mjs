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
  s.setHeader('Access-Control-Allow-Origin', '*');
  s.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Content-Disposition');
  s.setHeader('Content-Disposition', 'attachment; filename="my file.bin"');
  const m = /bytes=(\d+)-(\d+)/.exec(q.headers.range || '');
  if (!m) { s.writeHead(200, { 'Content-Length': data.length }); return s.end(data); }
  const a = +m[1], b = Math.min(+m[2], data.length - 1);
  if (a === 1_048_576 && failOnce) { failOnce = false; s.destroy(); return; }
  s.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Content-Length': b - a + 1 });
  s.end(data.subarray(a, b + 1));
});
await new Promise((res) => srv.listen(0, res));
const url = `http://127.0.0.1:${srv.address().port}/x`;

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

srv.close();
console.log('all tests passed');

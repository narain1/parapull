import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { probeMedia, unwrapPng, sniffContainer, kinds, describe } from '../js/probe.js';
import { parsePlaylist, planHls, loadMedia } from '../js/hls.js';
import { Downloader } from '../js/downloader.js';

const fx = (n) => new Uint8Array(fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url)));
const ts = fx('ts0.ts');

// ---- format probing on real ffmpeg output
let p = probeMedia(ts);
assert.equal(p.container, 'ts'); assert.equal(p.ext, 'ts');
assert.deepEqual(p.streams.filter((s) => s.type !== 'data').map((s) => `${s.type}:${s.codec}`), ['video:h264', 'audio:aac']);
p = probeMedia(fx('v0.m4s'), fx('v_init.mp4'));
assert.equal(p.container, 'fmp4'); assert.equal(p.ext, 'mp4');
assert.deepEqual(p.streams, [{ type: 'video', codec: 'h264', width: 64, height: 48 }]);
p = probeMedia(fx('a0.m4s'), fx('a_init.mp4'));
assert.equal(p.ext, 'm4a'); assert.equal(p.streams[0].codec, 'aac'); assert.equal(p.streams[0].sampleRate, 48000);
p = probeMedia(fx('a.aac'));
assert.equal(p.container, 'adts'); assert.equal(p.streams[0].sampleRate, 44100);
assert.equal(sniffContainer(new Uint8Array(64)), 'unknown');
console.log('probe:', describe(probeMedia(ts)), '|', describe(probeMedia(fx('v0.m4s'), fx('v_init.mp4'))));

// ---- PNG wrappers
const chunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); Buffer.from(data).copy(b, 8);
  b.writeUInt32BE(zlib.crc32 ? zlib.crc32(b.subarray(4, 8 + data.length)) : 0, 8 + data.length);
  return b;
};
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]));
const IEND = chunk('IEND', Buffer.alloc(0));
const trailing = Buffer.concat([SIG, IHDR, IEND, ts]);
const prvt = Buffer.concat([SIG, IHDR, chunk('prVt', ts.subarray(0, 3000)), chunk('prVt', ts.subarray(3000)), IEND]);
assert.deepEqual(unwrapPng(new Uint8Array(trailing)), ts);
assert.deepEqual(unwrapPng(new Uint8Array(prvt)), ts);
assert.throws(() => unwrapPng(new Uint8Array(Buffer.concat([SIG, IHDR, IEND]))), /no hidden media/);
assert.throws(() => unwrapPng(new Uint8Array(Buffer.concat([SIG, IHDR]))), /invalid PNG wrapper/);
p = probeMedia(new Uint8Array(trailing));
assert.equal(p.wrapped, true); assert.equal(p.container, 'ts');
assert.ok(kinds(p).has('video') && kinds(p).has('audio'));

// ---- playlist validation (same conditions as the Python script)
const B = 'https://x.io/p/';
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n#EXT-X-ENDLIST', B), /missing its URI/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', B), /missing its URI/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",IV=12\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', B), /IV must be/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="ftp://k"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', B), /HTTP or HTTPS/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-ENDLIST', B), /explicit IV/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-MAP:BYTERANGE="1@0"\n#EXTINF:1,\na.m4s\n#EXT-X-ENDLIST', B), /no URI/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-ENDLIST', B), /no media segments/);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', B), /SAMPLE-AES\/DRM/);
assert.ok(parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x0123456789abcdef0123456789ABCDEF\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', B));

// ---- end to end: ".png" segments, PNG-wrapped + AES-128 in both orders, parallel download
const key = crypto.randomBytes(16);
const enc = (buf, seq) => { const iv = Buffer.alloc(16); iv.writeUInt32BE(seq, 12); const c = crypto.createCipheriv('aes-128-cbc', key, iv); return Buffer.concat([c.update(buf), c.final()]); };
const plain = [fx('ts0.ts'), fx('ts1.ts')].flatMap((b) => [b, b, b]); // 6 segments
const served = plain.map((b, i) => i % 2
  ? Buffer.concat([SIG, IHDR, IEND, enc(b, i)])            // PNG(encrypted TS)
  : enc(Buffer.concat([SIG, IHDR, chunk('prVt', b), IEND]), i)); // encrypted(PNG(TS))
const srv = http.createServer((q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*');
  if (q.url === '/v.m3u8') return s.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n' + plain.map((_, i) => `#EXTINF:1,\nimg${i}.png\n`).join('') + '#EXT-X-ENDLIST');
  if (q.url === '/k') return s.end(key);
  const m = /^\/img(\d+)\.png$/.exec(q.url);
  if (!m) { s.writeHead(404); return s.end(); }
  s.setHeader('Content-Type', 'image/png'); s.end(served[+m[1]]);
});
await new Promise((r) => srv.listen(0, r));
const media = await loadMedia(`http://127.0.0.1:${srv.address().port}/v.m3u8`, {});
const st = { parts: new Map(), async hasPart() { return null; },
  async writePart(n) { const c = []; return { write: async (b) => c.push(Buffer.from(b)), close: async () => this.parts.set(n, Buffer.concat(c)), abort: async () => {} }; },
  async finish(name, names) { this.out = Buffer.concat(names.map((n) => this.parts.get(n))); return { where: name }; }, async cleanup() {} };
const d = new Downloader({ req: { url: 'x', headers: {} }, info: { size: null, ranges: false }, storage: st, plan: planHls([{ media, name: 'o.ts' }]), connections: 4 });
await d.start();
assert.equal(d.status, 'done', d.error);
assert.ok(st.out.equals(Buffer.concat(plain)), 'unwrapped/decrypted output differs');
assert.equal(probeMedia(new Uint8Array(st.out)).container, 'ts');
srv.close();
console.log('probe tests passed');

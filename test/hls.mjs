import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { parsePlaylist, planHls, loadHls, loadMedia, containerOf, ivFor } from '../js/hls.js';
import { Downloader } from '../js/downloader.js';

// ---- parser
const master = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=29.970,AUDIO="aud"
hi/index.m3u8
`, 'https://cdn.x/v/master.m3u8');
assert.equal(master.type, 'master');
assert.equal(master.variants[0].height, 1080);
assert.equal(master.variants[0].bandwidth, 4500000);
assert.equal(master.variants[0].uri, 'https://cdn.x/v/hi/index.m3u8');
assert.equal(master.audio[0].uri, 'https://cdn.x/v/audio/en.m3u8');

const br = parsePlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="main.mp4",BYTERANGE="700@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@700
main.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:1200
main.mp4
#EXT-X-ENDLIST`, 'https://cdn.x/v/p.m3u8');
assert.deepEqual(br.segments.map((s) => s.range), [{ start: 700, end: 1699 }, { start: 1700, end: 2899 }]);
assert.equal(br.duration, 8);
assert.equal(containerOf(br), 'mp4');
const plan0 = planHls([{ media: br, name: 'x.mp4' }]);
assert.equal(plan0.pieces.length, 3); // init + 2 segments
assert.equal(plan0.pieces[0].kind, 'init');
assert.deepEqual([...ivFor({ iv: null }, 5)].slice(12), [0, 0, 0, 5]);
assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', 'https://x/'), /DRM/);

// ---- end-to-end: master -> variant (AES-128) + separate audio, parallel segments
const key = crypto.randomBytes(16);
const segs = Array.from({ length: 12 }, () => crypto.randomBytes(50_000 + Math.floor(Math.random() * 30_000)));
const aud = Array.from({ length: 12 }, () => crypto.randomBytes(8_000));
const enc = (buf, seq) => {
  const iv = Buffer.alloc(16); iv.writeUInt32BE(seq, 12);
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(buf), c.final()]);
};
let inflight = 0, maxInflight = 0;
const srv = http.createServer(async (q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*');
  const u = q.url;
  if (u === '/m.m3u8') return s.end(`#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,AUDIO="a"\nv.m3u8\n`);
  if (u === '/v.m3u8') return s.end(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n` + segs.map((_, i) => `#EXTINF:2.0,\ns${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n');
  if (u === '/a.m3u8') return s.end('#EXTM3U\n' + aud.map((_, i) => `#EXTINF:2.0,\na${i}.aac\n`).join('') + '#EXT-X-ENDLIST\n');
  if (u === '/k.bin') return s.end(key);
  let m = /^\/s(\d+)\.ts$/.exec(u);
  const body = m ? enc(segs[+m[1]], +m[1]) : (m = /^\/a(\d+)\.aac$/.exec(u)) ? aud[+m[1]] : null;
  if (!body) { s.writeHead(404); return s.end(); }
  inflight++; maxInflight = Math.max(maxInflight, inflight);
  await new Promise((r) => setTimeout(r, 30));
  inflight--;
  s.writeHead(200, { 'Content-Length': body.length }); s.end(body);
});
await new Promise((r) => srv.listen(0, r));
const base = `http://127.0.0.1:${srv.address().port}`;

class MemStorage {
  parts = new Map(); outs = {};
  async hasPart(n, size) { const p = this.parts.get(n); return p && (size == null ? p.length : p.length === size ? size : null) || null; }
  async writePart(n) { const c = []; return { write: async (b) => { c.push(Buffer.from(b)); }, close: async () => { this.parts.set(n, Buffer.concat(c)); }, abort: async () => {} }; }
  async finish(name, names) { this.outs[name] = Buffer.concat(names.map((n) => this.parts.get(n))); return { where: name }; }
  async cleanup() {}
}

const req = { url: `${base}/m.m3u8`, headers: {}, warnings: [] };
const r = await loadHls(req);
assert.ok(r.master);
const v = await loadMedia(r.master.variants[0].uri, {});
const a = await loadMedia(r.master.audio[0].uri, {});
assert.equal(v.encrypted, true);
assert.equal(containerOf(v), 'ts'); assert.equal(containerOf(a, true), 'aac');
const plan = planHls([{ media: v, name: 'out.ts' }, { media: a, name: 'out.audio.aac' }]);
const st = new MemStorage();
const d = new Downloader({ req, info: { size: null, ranges: false, name: 'out.ts' }, storage: st, plan, connections: 6 });
await d.start();
assert.equal(d.status, 'done', d.error);
assert.ok(st.outs['out.ts'].equals(Buffer.concat(segs)), 'decrypted video differs');
assert.ok(st.outs['out.audio.aac'].equals(Buffer.concat(aud)), 'audio differs');
assert.ok(maxInflight > 1, 'segments were not fetched in parallel');
console.log(`hls: ${plan.pieces.length} segments, max ${maxInflight} in parallel, decrypted OK`);
srv.close();
console.log('hls tests passed');

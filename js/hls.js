// HLS (m3u8) support: playlist parsing, quality list, segment plan, AES-128 decryption.

import { PIECE } from './downloader.js';
import { sanitizeFilename, filenameFromUrl } from './parse.js';

export const isM3u8Url = (url) => /\.m3u8?$/i.test(new URL(url).pathname);
export const isM3u8Type = (type) => /mpegurl/i.test(type || '');
export const looksLikeM3u8 = (text) => /^\uFEFF?#EXTM3U/.test(text);

/** Parses `KEY=VALUE,KEY="quoted, value"` attribute lists. */
export function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}

const resolve = (uri, base) => new URL(uri, base).href;

function parseByterange(v, prevEnd) {
  const [len, off] = v.split('@');
  const start = off != null ? Number(off) : prevEnd;
  return { start, end: start + Number(len) - 1 };
}

/**
 * Returns either
 *   { type: 'master', variants: [...], audio: [...] }
 *   { type: 'media', segments: [...], duration, endList, encrypted }
 */
export function parsePlaylist(text, baseUrl) {
  if (!looksLikeM3u8(text)) throw new Error('Not an HLS playlist (missing #EXTM3U).');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [], audio = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j >= lines.length) break;
        const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
        variants.push({
          uri: resolve(lines[j], baseUrl), bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
          peakBandwidth: Number(a.BANDWIDTH) || 0, width: w || 0, height: h || 0, codecs: a.CODECS || '',
          frameRate: Number(a['FRAME-RATE']) || 0, audioGroup: a.AUDIO || null, name: a.NAME || '',
        });
        i = j;
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(l.slice(13));
        if (a.TYPE === 'AUDIO') {
          audio.push({ groupId: a['GROUP-ID'], name: a.NAME || a.LANGUAGE || 'audio', language: a.LANGUAGE || '',
            isDefault: a.DEFAULT === 'YES', uri: a.URI ? resolve(a.URI, baseUrl) : null });
        }
      }
    }
    // Best first; same resolution sorted by bitrate.
    variants.sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth));
    return { type: 'master', variants, audio };
  }

  const segments = [];
  let duration = 0, seq = 0, endList = false, key = null, map = null, pendingDur = 0;
  const lastEnd = new Map(); // uri -> end of previous byterange, for "len" without "@offset"
  let encrypted = false, unsupported = null, br = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(l.slice(22)) || 0;
    else if (l.startsWith('#EXT-X-ENDLIST')) endList = true;
    else if (l.startsWith('#EXTINF:')) pendingDur = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.slice(11));
      if (a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128' && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) {
        key = { uri: resolve(a.URI, baseUrl), iv: a.IV || null }; encrypted = true;
      } else unsupported = `${a.METHOD}${a.KEYFORMAT ? ' (' + a.KEYFORMAT + ')' : ''}`;
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.slice(11));
      const uri = resolve(a.URI, baseUrl);
      map = { uri, range: a.BYTERANGE ? parseByterange(a.BYTERANGE, 0) : null, key };
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      br = l.slice(17);
    } else if (!l.startsWith('#')) {
      const uri = resolve(l, baseUrl);
      let range = null;
      if (br) { range = parseByterange(br, lastEnd.get(uri) ?? 0); lastEnd.set(uri, range.end + 1); br = null; }
      segments.push({ uri, range, duration: pendingDur, seq: seq + segments.length, key, map });
      duration += pendingDur; pendingDur = 0;
    }
  }
  if (unsupported) throw new Error(`This stream uses ${unsupported} encryption (DRM), which cannot be downloaded.`);
  return { type: 'media', segments, duration, endList, encrypted };
}

export async function fetchText(url, headers, signal) {
  const res = await fetch(url, { headers, credentials: 'omit', cache: 'no-store', signal });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return { text: await res.text(), url: res.url || url };
}

/** Load a URL known (or suspected) to be HLS. Returns { master, media, url }. */
export async function loadHls(req, signal) {
  const { text, url } = await fetchText(req.url, req.headers, signal);
  const pl = parsePlaylist(text, url);
  return pl.type === 'master' ? { master: pl, url } : { media: pl, url };
}

export async function loadMedia(url, headers, signal) {
  const r = await fetchText(url, headers, signal);
  const pl = parsePlaylist(r.text, r.url);
  if (pl.type !== 'media') throw new Error('Expected a media playlist.');
  if (!pl.endList) pl.live = true;
  return pl;
}

/** "mp4" for fragmented MP4 (has EXT-X-MAP), otherwise TS / packed audio by extension. */
export function containerOf(media, isAudio) {
  if (media.segments.some((s) => s.map)) return isAudio ? 'm4a' : 'mp4';
  const ext = (new URL(media.segments[0]?.uri || 'x:/a.ts').pathname.split('.').pop() || '').toLowerCase();
  if (['aac', 'mp3', 'ac3', 'ec3'].includes(ext)) return ext;
  return 'ts';
}

export function defaultHlsName(req) {
  const base = (req.filename || filenameFromUrl(req.url)).replace(/\.m3u8?$/i, '');
  // Playlists are often called index/master/playlist; use the parent folder name instead.
  if (/^(index|master|playlist|main|video|chunklist.*)$/i.test(base)) {
    const parts = new URL(req.url).pathname.split('/').filter(Boolean);
    const dir = parts.length > 1 ? decodeURIComponent(parts[parts.length - 2]) : '';
    return sanitizeFilename(dir && dir.length < 60 ? dir : 'video');
  }
  return sanitizeFilename(base);
}

/**
 * Builds downloader pieces for one or more media playlists. Each track becomes one output file.
 * tracks: [{ media, name }]  ->  { pieces, outputs: [{ name, pieces: [i...] }] }
 */
export function planHls(tracks) {
  const pieces = [], outputs = [];
  for (const { media, name } of tracks) {
    const ids = [];
    let lastMap = null;
    const add = (seg, kind) => {
      const i = pieces.length;
      pieces.push({
        i, url: seg.uri, range: seg.range, key: seg.key, seq: seg.seq, kind,
        start: i, end: i, size: seg.range ? seg.range.end - seg.range.start + 1 : null,
        expect: null, got: 0, state: PIECE.PENDING, conn: -1, duration: seg.duration || 0,
      });
      ids.push(i);
    };
    for (const s of media.segments) {
      if (s.map && s.map !== lastMap) { add({ uri: s.map.uri, range: s.map.range, key: s.map.key, seq: 0 }, 'init'); lastMap = s.map; }
      add(s, 'segment');
    }
    outputs.push({ name, pieces: ids });
  }
  return { pieces, outputs };
}

// ------------------------------------------------------------------ AES-128
const keyCache = new Map();

export async function getKey(uri, headers, signal) {
  if (!keyCache.has(uri)) {
    keyCache.set(uri, (async () => {
      const res = await fetch(uri, { headers, credentials: 'omit', signal });
      if (!res.ok) throw new Error(`key ${res.status}`);
      const raw = await res.arrayBuffer();
      if (raw.byteLength !== 16) throw new Error(`key is ${raw.byteLength} bytes, expected 16`);
      return crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
    })().catch((e) => { keyCache.delete(uri); throw e; }));
  }
  return keyCache.get(uri);
}

export function ivFor(key, seq) {
  const iv = new Uint8Array(16);
  if (key.iv) {
    const hex = key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, seq >>> 0); // media sequence number, big-endian
    new DataView(iv.buffer).setUint32(8, Math.floor(seq / 2 ** 32));
  }
  return iv;
}

export async function decrypt(buf, key, seq, headers, signal) {
  const k = await getKey(key.uri, headers, signal);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(key, seq) }, k, buf));
}

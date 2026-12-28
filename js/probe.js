// Byte-level media probing: many HLS servers lie about (or hide) the real segment format,
// e.g. MPEG-TS served as ".jpg"/".png", or wrapped inside a real PNG. This identifies the
// container from the bytes and reads the codecs, the way ffprobe would.

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

export const isPng = (b) => b.length >= 8 && PNG_SIG.every((v, i) => b[i] === v);

/**
 * Media hidden in a PNG: either in private "prVt" chunks, or appended after IEND.
 * Non-PNG input is returned unchanged.
 */
export function unwrapPng(b) {
  if (!isPng(b)) return b;
  let pos = 8;
  const embedded = [];
  while (pos + 12 <= b.length) {
    const n = u32(b, pos), kind = fourcc(b, pos + 4), end = pos + 12 + n;
    if (end > b.length) break;
    if (kind === 'prVt') embedded.push(b.subarray(pos + 8, pos + 8 + n));
    pos = end;
    if (kind === 'IEND') {
      if (embedded.length) return concat(embedded);
      if (pos === b.length) throw new Error('PNG segment contains no hidden media');
      return b.subarray(pos);
    }
  }
  throw new Error('invalid PNG wrapper');
}

function skipId3(b) {
  let o = 0;
  while (b.length >= o + 10 && b[o] === 0x49 && b[o + 1] === 0x44 && b[o + 2] === 0x33) { // "ID3"
    const size = ((b[o + 6] & 0x7f) << 21) | ((b[o + 7] & 0x7f) << 14) | ((b[o + 8] & 0x7f) << 7) | (b[o + 9] & 0x7f);
    o += 10 + size + (b[o + 5] & 0x10 ? 10 : 0);
  }
  return o;
}

const MP4_BOXES = new Set(['ftyp', 'styp', 'moov', 'moof', 'sidx', 'emsg', 'prft', 'free', 'mdat']);

/** Container name: 'ts' | 'fmp4' | 'adts' | 'mp3' | 'ac3' | 'eac3' | 'webvtt' | 'png' | 'unknown'. */
export function sniffContainer(b) {
  if (isPng(b)) return 'png';
  if (b.length >= 8 && MP4_BOXES.has(fourcc(b, 4))) return 'fmp4';
  for (const stride of [188, 192]) { // TS, or M2TS with 4-byte timestamps
    const s = stride === 192 ? 4 : 0;
    // Allow some leading junk: find the first offset where three packets line up.
    for (let o = s; o < Math.min(b.length, 1024); o++) {
      if (b[o] === 0x47 && b[o + stride] === 0x47 && (b.length < o + 2 * stride + 1 || b[o + 2 * stride] === 0x47)) return 'ts';
    }
  }
  const o = skipId3(b);
  if (b.length > o + 2) {
    if (b[o] === 0xff && (b[o + 1] & 0xf6) === 0xf0) return 'adts';
    if (b[o] === 0x0b && b[o + 1] === 0x77) return ((b[o + 5] >> 3) & 0x1f) > 10 ? 'eac3' : 'ac3';
    if (b[o] === 0xff && (b[o + 1] & 0xe0) === 0xe0 && ((b[o + 1] >> 1) & 3) !== 0) return 'mp3';
  }
  if (/^\uFEFF?WEBVTT/.test(new TextDecoder().decode(b.subarray(0, 16)))) return 'webvtt';
  return 'unknown';
}

// ------------------------------------------------------------- MPEG-TS
const TS_TYPES = {
  0x01: ['video', 'mpeg1video'], 0x02: ['video', 'mpeg2video'], 0x1b: ['video', 'h264'], 0x24: ['video', 'hevc'],
  0x10: ['video', 'mpeg4'], 0xea: ['video', 'vc1'], 0x33: ['video', 'vvc'],
  0x03: ['audio', 'mp2'], 0x04: ['audio', 'mp3'], 0x0f: ['audio', 'aac'], 0x11: ['audio', 'aac_latm'],
  0x81: ['audio', 'ac3'], 0x87: ['audio', 'eac3'], 0x82: ['audio', 'dts'],
  0xdb: ['video', 'h264 (SAMPLE-AES)'], 0xcf: ['audio', 'aac (SAMPLE-AES)'], 0xc1: ['audio', 'ac3 (SAMPLE-AES)'],
  0x15: ['data', 'id3'], 0x06: ['data', 'private'],
};

function probeTs(b) {
  let start = 0;
  while (start < 1024 && !(b[start] === 0x47 && b[start + 188] === 0x47)) start++;
  let pmtPid = null;
  const streams = [];
  for (let o = start; o + 188 <= b.length; o += 188) {
    if (b[o] !== 0x47) continue;
    const pusi = b[o + 1] & 0x40, pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2], afc = (b[o + 3] >> 4) & 3;
    let p = o + 4;
    if (afc === 2) continue;
    if (afc === 3) p += 1 + b[p];
    if (!pusi) continue;
    p += 1 + b[p]; // pointer field
    if (pid === 0 && b[p] === 0x00 && pmtPid == null) {
      const len = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      for (let q = p + 8; q + 4 <= p + 3 + len - 4; q += 4) {
        const prog = (b[q] << 8) | b[q + 1];
        if (prog !== 0) { pmtPid = ((b[q + 2] & 0x1f) << 8) | b[q + 3]; break; }
      }
    } else if (pid === pmtPid && b[p] === 0x02) {
      const len = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      const end = p + 3 + len - 4;
      let q = p + 12 + (((b[p + 10] & 0x0f) << 8) | b[p + 11]);
      while (q + 5 <= end) {
        const type = b[q], esPid = ((b[q + 1] & 0x1f) << 8) | b[q + 2], esLen = ((b[q + 3] & 0x0f) << 8) | b[q + 4];
        let [kind, codec] = TS_TYPES[type] ?? ['data', `0x${type.toString(16)}`];
        if (type === 0x06) { // private PES: look for AC-3 / E-AC-3 descriptors
          for (let d = q + 5; d < q + 5 + esLen; d += 2 + b[d + 1]) {
            if (b[d] === 0x6a) { kind = 'audio'; codec = 'ac3'; } else if (b[d] === 0x7a) { kind = 'audio'; codec = 'eac3'; }
          }
        }
        streams.push({ type: kind, codec, pid: esPid });
        q += 5 + esLen;
      }
      return { container: 'ts', streams };
    }
  }
  return { container: 'ts', streams, incomplete: true };
}

// ------------------------------------------------------------- MP4 / fMP4
const MP4_CODECS = {
  avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', av01: 'av1', vp09: 'vp9', dvh1: 'hevc (Dolby Vision)', dvhe: 'hevc (Dolby Vision)',
  mp4a: 'aac', 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', fLaC: 'flac', alac: 'alac', 'ac-4': 'ac4',
  wvtt: 'webvtt', stpp: 'ttml', encv: 'encrypted video', enca: 'encrypted audio',
};

function* boxes(b, start, end) {
  for (let o = start; o + 8 <= end;) {
    let size = u32(b, o), hdr = 8;
    const type = fourcc(b, o + 4);
    if (size === 1) { size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12); hdr = 16; } else if (size === 0) size = end - o;
    if (size < hdr) return;
    yield { type, start: o, body: o + hdr, end: Math.min(end, o + size) };
    o += size;
  }
}
const child = (b, box, type) => { for (const c of boxes(b, box.body, box.end)) if (c.type === type) return c; return null; };

function probeMp4(b) {
  const streams = [];
  let hasMoov = false, brand = '';
  for (const top of boxes(b, 0, b.length)) {
    if (top.type === 'ftyp') brand = fourcc(b, top.body);
    if (top.type !== 'moov') continue;
    hasMoov = true;
    for (const trak of boxes(b, top.body, top.end)) {
      if (trak.type !== 'trak') continue;
      const mdia = child(b, trak, 'mdia'); if (!mdia) continue;
      const hdlr = child(b, mdia, 'hdlr');
      const handler = hdlr ? fourcc(b, hdlr.body + 8) : '';
      const stsd = child(b, child(b, child(b, mdia, 'minf') ?? mdia, 'stbl') ?? mdia, 'stsd');
      let fmt = stsd ? fourcc(b, stsd.body + 12) : '?';
      const entry = stsd ? stsd.body + 8 : 0;
      if ((fmt === 'encv' || fmt === 'enca') && stsd) { // original format inside sinf/frma
        for (const sinf of boxes(b, entry + (fmt === 'encv' ? 86 : 36), stsd.end)) {
          if (sinf.type === 'sinf') { const frma = child(b, sinf, 'frma'); if (frma) fmt = fourcc(b, frma.body); }
        }
      }
      const type = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : handler === 'subt' || handler === 'text' ? 'subtitle' : 'data';
      const s = { type, codec: MP4_CODECS[fmt] ?? fmt };
      if (type === 'video' && stsd) { s.width = (b[entry + 32] << 8) | b[entry + 33]; s.height = (b[entry + 34] << 8) | b[entry + 35]; }
      if (type === 'audio' && stsd) { s.channels = (b[entry + 24] << 8) | b[entry + 25]; s.sampleRate = (b[entry + 32] << 8) | b[entry + 33]; }
      streams.push(s);
    }
  }
  return { container: hasMoov ? 'mp4' : 'fmp4-fragment', brand, streams, incomplete: !hasMoov };
}

// ------------------------------------------------------------- elementary audio
const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function probeAudio(b, container) {
  const o = skipId3(b);
  if (container === 'adts') {
    return { container, streams: [{ type: 'audio', codec: 'aac', sampleRate: ADTS_RATES[(b[o + 2] >> 2) & 0xf],
      channels: ((b[o + 2] & 1) << 2) | (b[o + 3] >> 6) }] };
  }
  return { container, streams: [{ type: 'audio', codec: container }] };
}

/**
 * Probe a segment (plus the init segment for fMP4). Returns
 * { container, ext, wrapped, streams: [{ type, codec, width?, height?, sampleRate?, channels? }] }.
 */
export function probeMedia(segment, init = null) {
  const wrapped = isPng(segment);
  const seg = unwrapPng(segment);
  const c = sniffContainer(seg);
  let r;
  if (c === 'ts') r = probeTs(seg);
  else if (c === 'fmp4') {
    r = probeMp4(seg);
    if (r.incomplete && init) { const i = probeMp4(unwrapPng(init)); r = { ...i, container: 'fmp4' }; }
    else if (r.incomplete) r.container = 'fmp4';
  } else if (['adts', 'mp3', 'ac3', 'eac3'].includes(c)) r = probeAudio(seg, c);
  else r = { container: c, streams: [] };
  r.wrapped = wrapped;
  const order = { video: 0, audio: 1, subtitle: 2, data: 3 };
  r.streams.sort((x, y) => order[x.type] - order[y.type]);
  const hasVideo = r.streams.some((s) => s.type === 'video');
  r.ext = { ts: 'ts', mp4: hasVideo ? 'mp4' : 'm4a', fmp4: hasVideo ? 'mp4' : 'm4a', 'fmp4-fragment': 'mp4', adts: 'aac', mp3: 'mp3', ac3: 'ac3', eac3: 'eac3', webvtt: 'vtt' }[r.container] ?? 'bin';
  return r;
}

export const kinds = (probe) => new Set((probe?.streams ?? []).map((s) => s.type));

export function describe(p) {
  if (!p) return '';
  const names = { ts: 'MPEG-TS', mp4: 'MP4', fmp4: 'fMP4', 'fmp4-fragment': 'fMP4 fragment', adts: 'AAC (ADTS)', mp3: 'MP3', ac3: 'AC-3', eac3: 'E-AC-3', webvtt: 'WebVTT', unknown: 'unknown format' };
  const streams = p.streams.filter((s) => s.type !== 'data').map((s) =>
    s.type === 'video' ? `${s.codec}${s.height ? ` ${s.width}×${s.height}` : ''}`
      : s.type === 'audio' ? `${s.codec}${s.sampleRate ? ` ${Math.round(s.sampleRate / 100) / 10} kHz` : ''}${s.channels ? ` ${s.channels}ch` : ''}` : s.codec);
  return `${p.wrapped ? 'PNG-wrapped ' : ''}${names[p.container] ?? p.container}${streams.length ? ' · ' + streams.join(' + ') : ''}`;
}

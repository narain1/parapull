import { parseInput, sanitizeFilename } from './parse.js';
import { probe, Downloader, planPieces, PIECE } from './downloader.js';
import { createStorage, supportsDisk, supportsSaveAs, SaveAsStorage } from './storage.js';
import { drawGrid, drawTimeline, drawStrip, drawSpark, hitGrid, hitTimeline, hue } from './viz.js';
import { isM3u8Url, isM3u8Type, loadHls, loadMedia, planHls, containerOf, defaultHlsName, fetchResource, processSegment } from './hls.js';
import { probeMedia, kinds, describe, isPng } from './probe.js';
import { muxToMp4, loadFfmpeg, MUX_LIMIT } from './mux.js';
import { detectServer, api, RemoteJob } from './remote.js';
import { fetchText } from './hls.js';

const $ = (id) => document.getElementById(id);
const fmtBytes = (n) => {
  if (n == null || !isFinite(n)) return '–';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || !i ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (s == null || !isFinite(s)) return '–';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};
const fmtRate = (bps) => bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1e3)} kbps`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clamp = (v, lo, hi, d) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const EXT = /\.[a-z0-9]{1,5}$/i;

let req = null, info = null, dl = null, preview = [];
// Server mode: this page is served by the Parapull server (e.g. on a NAS); jobs run there.
let SERVER = null;
const viaServer = (url, headers) => api('playlist', { url, headers });
const playlistFetcher = () => (SERVER ? viaServer : fetchText);
let hls = null; // { master, url, media, variant, audioMedia, plan, container, audioContainer, estimate }
let view = 'grid';
let history = [], lastSample = 0, lastConnBytes = [], connSpeed = [], retries = 0;
let lanes = [], lastStats = 0;

function log(msg) {
  const el = $('log');
  el.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}
function notice(text, kind = 'error') {
  const el = $('msg');
  el.textContent = text; el.className = `notice ${kind}`;
  el.classList.toggle('hidden', !text);
}
function busy(on) { $('analyze').disabled = on; $('analyze').textContent = on ? 'Contacting…' : 'Analyze'; }

// ------------------------------------------------------------ analyze
$('analyze').onclick = async () => {
  $('warnings').innerHTML = '';
  notice('');
  try { req = parseInput($('input').value, { server: !!SERVER }); }
  catch (e) { notice(e.message); return; }
  for (const w of req.warnings) $('warnings').insertAdjacentHTML('beforeend', `<li>${esc(w)}</li>`);
  busy(true);
  try {
    hls = null;
    if (isM3u8Url(req.url)) await analyzeHls();
    else {
      info = SERVER ? await api('probe-file', { req }) : await probe(req);
      if (isM3u8Type(info.type)) await analyzeHls(); else showJob();
    }
  } catch (e) {
    notice(`Could not load: ${e.message}. If the server blocks cross-origin requests (CORS), a browser page cannot read it.`);
  } finally { busy(false); }
};

async function analyzeHls() {
  const r = await loadHls(req, undefined, playlistFetcher());
  hls = { url: r.url, master: r.master ?? null, videoUri: r.url, audioUri: null };
  info = { size: null, ranges: false, type: 'application/vnd.apple.mpegurl', name: defaultHlsName(req), protocol: SERVER ? 'server' : '' };
  $('saveas').value = '';
  if (r.media) await setMedia(r.media, null);
  else {
    if (!r.master.variants.length) throw new Error('The master playlist lists no streams.');
    fillQualityPicker();
    await selectVariant(0);
  }
  showJob();
}

function fillQualityPicker() {
  const { variants, audio } = hls.master;
  $('variant').innerHTML = variants.map((v, i) => {
    const res = v.height ? `${v.height}p` : v.name || `Stream ${i + 1}`;
    const extra = [v.width && v.height ? `${v.width}×${v.height}` : '', v.bandwidth ? fmtRate(v.bandwidth) : '',
      v.frameRate ? `${Math.round(v.frameRate)} fps` : '',
      v.codecs.split(',').map((c) => c.trim().split('.')[0]).filter(Boolean).join('+')].filter(Boolean).join(' · ');
    return `<option value="${i}">${esc(res)}${extra ? ' — ' + esc(extra) : ''}</option>`;
  }).join('');
  const groups = new Set(variants.map((v) => v.audioGroup).filter(Boolean));
  const seen = new Set();
  const tracks = audio.filter((a) => groups.has(a.groupId) && a.uri && !seen.has(a.name) && seen.add(a.name));
  $('audio-row').classList.toggle('hidden', !tracks.length);
  $('audio').innerHTML = tracks.map((a) => `<option value="${audio.indexOf(a)}">${esc(a.name)}${a.language ? ' (' + esc(a.language) + ')' : ''}</option>`).join('')
    + '<option value="-1">No separate audio</option>';
  const def = tracks.find((a) => a.isDefault) ?? tracks[0];
  if (def) $('audio').value = String(audio.indexOf(def));
}

async function selectVariant(i) {
  const v = hls.master.variants[i];
  const media = await loadMedia(v.uri, req.headers, undefined, playlistFetcher());
  hls.videoUri = v.uri; hls.audioUri = null;
  let audioMedia = null;
  const ai = Number($('audio').value);
  const a = ai >= 0 ? hls.master.audio[ai] : null;
  if (v.audioGroup && a) {
    // Use the same-named track from this variant's own group (groups often differ per bitrate).
    const t = hls.master.audio.find((x) => x.groupId === v.audioGroup && x.name === a.name && x.uri) ?? a;
    audioMedia = await loadMedia(t.uri, req.headers, undefined, playlistFetcher());
    hls.audioUri = t.uri;
  }
  await setMedia(media, v, audioMedia);
}

async function setMedia(media, variant, audioMedia = null) {
  if (media.live) throw new Error('This is a live stream (no #EXT-X-ENDLIST). Only finished (VOD) streams can be downloaded.');
  if (!media.segments.length) throw new Error('The playlist has no segments.');
  Object.assign(hls, { media, variant, audioMedia });
  hls.estimate = variant?.bandwidth ? (variant.bandwidth * media.duration) / 8 : null;
  // Playlists often hide the real format (".jpg" TS segments, PNG wrappers), so look at the bytes.
  $('probe-info').textContent = 'Probing segment format…';
  hls.probe = { video: await probeTrack(media), audio: audioMedia ? await probeTrack(audioMedia) : null };
  hls.container = hls.probe.video?.ext ?? containerOf(media, false);
  hls.audioContainer = audioMedia ? hls.probe.audio?.ext ?? containerOf(audioMedia, true) : null;
  showProbe();
  applyExtension();
  rebuildHlsPlan();
}

/** Fetch the init segment (if any) and the first segment, unwrap/decrypt them, and identify the format. */
async function probeTrack(media) {
  const first = media.segments[0];
  if (SERVER) {
    try {
      const r = await api('probe-track', { first, headers: req.headers });
      if (r.container === 'unknown') log(`Unrecognised segment format in ${first.uri} (first bytes: ${r.head})`);
      return r;
    } catch (e) { log(`Could not probe ${first.uri}: ${e.message}`); return null; }
  }
  try {
    let init = null;
    if (first.map) {
      init = await processSegment(await fetchResource(first.map.uri, first.map.range, req.headers), { key: first.map.key, seq: 0, url: first.map.uri }, req.headers);
    }
    const raw = await fetchResource(first.uri, first.range, req.headers);
    const seg = await processSegment(raw, { key: first.key, seq: first.seq, url: first.uri }, req.headers);
    const r = probeMedia(seg, init);
    r.wrapped ||= isPng(raw);
    if (r.container === 'unknown') log(`Unrecognised segment format in ${first.uri} (first bytes: ${[...seg.slice(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join(' ')})`);
    return r;
  } catch (e) {
    log(`Could not probe ${first.uri}: ${e.message}`);
    return null;
  }
}

/** The checks the MP4 output needs: video in the main track, audio in the audio track or the main one. */
function muxProblem() {
  const v = hls.probe?.video, a = hls.probe?.audio;
  if (!v) return null; // unknown: let ffmpeg decide
  if (!kinds(v).has('video')) {
    return 'The selected playlist contains no video stream (it may be audio-only). Use the master M3U8 URL from the same video\'s network requests so the downloader can select video and its paired audio.';
  }
  const audioKinds = hls.audioMedia ? kinds(a ?? { streams: [{ type: 'audio' }] }) : kinds(v);
  if (!audioKinds.has('audio')) {
    return 'The selected playlist contains no audio stream. Use the master M3U8 URL so the downloader can select the paired audio rendition. MP4 output requires both video and audio.';
  }
  return null;
}

function showProbe() {
  const p = hls.probe, rows = [];
  rows.push(`<b>Video track:</b> ${p.video ? esc(describe(p.video)) : 'could not probe'}`);
  if (hls.audioMedia) rows.push(`<b>Audio track:</b> ${p.audio ? esc(describe(p.audio)) : 'could not probe'}`);
  const prob = muxProblem();
  if (prob) rows.push(`<span class="bad">${$('outmode').value === 'mp4' ? '' : 'Note: '}${esc(prob)}</span>`);
  $('probe-info').innerHTML = rows.join('<br>');
}

function outExt() { return $('outmode').value === 'mp4' ? 'mp4' : hls.container; }
function applyExtension() {
  const stem = ($('saveas').value.trim() || info.name).replace(EXT, '');
  $('saveas').value = `${sanitizeFilename(stem)}.${outExt()}`;
}
$('outmode').onchange = () => { if (!hls || dl) return; applyExtension(); rebuildHlsPlan(); showProbe(); renderMeta(); };

function rebuildHlsPlan() {
  const name = finalName();
  const tracks = [{ media: hls.media, name }];
  if (hls.audioMedia) tracks.push({ media: hls.audioMedia, name: `${name.replace(EXT, '')}.audio.${hls.audioContainer}` });
  if ($('outmode').value === 'raw' && hls.audioMedia) tracks[0].name = `${name.replace(EXT, '')}.${hls.container}`;
  hls.plan = planHls(tracks);
  preview = hls.plan.pieces;
}

$('variant').onchange = $('audio').onchange = async () => {
  if (dl) return;
  $('variant').disabled = $('audio').disabled = true;
  try { await selectVariant(Number($('variant').value)); renderMeta(); }
  catch (e) { notice(e.message); }
  finally { $('variant').disabled = $('audio').disabled = false; }
};

/** Name to save under: the "Save as" text, with the stream's extension added for HLS if missing. */
function finalName() {
  let n = sanitizeFilename($('saveas').value.trim() || info.name);
  if (hls && !EXT.test(n)) n += `.${outExt()}`;
  return n;
}
$('saveas').onchange = () => { if (hls && !dl) rebuildHlsPlan(); };

function chip(text, kind = '') { return `<span class="chip ${kind}">${esc(text)}</span>`; }

// Browsers send at most 6 requests at a time to one HTTP/1.1 host; extra "connections" just wait in the
// browser's queue holding pieces. HTTP/2 and HTTP/3 multiplex, so more streams are useful there.
function effectiveConns() {
  const want = clamp($('conns').value, 1, 32, 8);
  if (SERVER) return want; // no browser connection limit on the server
  return /^h[23]/.test(info?.protocol || '') ? want : Math.min(6, want);
}
// "Auto": about 6 pieces per connection, 512 KiB to 8 MiB, so the tail of the file stays short.
function chosenPieceSize() {
  const v = Number($('piece').value);
  if (v) return v;
  if (!info.size) return 4 << 20;
  const conns = effectiveConns();
  const q = 256 << 10;
  return Math.min(8 << 20, Math.max(512 << 10, Math.round(info.size / (conns * 6) / q) * q));
}
function rebuildPreview() {
  if (hls) rebuildHlsPlan();
  else preview = planPieces(info.size, info.ranges, chosenPieceSize());
  renderMeta();
}
$('piece').onchange = $('conns').onchange = () => { if (info && !dl) rebuildPreview(); };

function renderMeta() {
  $('map-note').textContent = hls ? 'segments in playback order' : 'left = first byte, right = last byte';
  $('pieces-label').textContent = $('pieces-head').textContent = hls ? 'Segments' : 'Pieces';
  const conns = chip(`${effectiveConns()} connections${info.protocol ? ' · ' + info.protocol : ''}`);
  if (hls) {
    const segs = hls.media.segments.length + (hls.audioMedia?.segments.length ?? 0);
    $('meta').innerHTML = [
      chip('HLS stream', 'good'),
      hls.variant?.height ? chip(`${hls.variant.height}p`) : '',
      chip(fmtTime(hls.media.duration)),
      chip(`${segs} segments`),
      chip((hls.probe?.video?.wrapped ? 'PNG-wrapped ' : '') + hls.container.toUpperCase() + (hls.audioMedia ? ` + ${hls.audioContainer.toUpperCase()} audio` : '')),
      $('outmode').value === 'mp4' ? chip('→ MP4', 'good') : '',
      hls.estimate ? chip(`≈ ${fmtBytes(hls.estimate)}`) : '',
      hls.media.encrypted ? chip('AES-128 · decrypted locally', 'warn') : '',
      conns,
    ].join('');
    const muxing = $('outmode').value === 'mp4';
    $('hls-note').textContent = muxing
      ? `After downloading, the ${hls.audioMedia ? 'video and audio tracks are' : 'stream is'} remuxed into one MP4 ${SERVER ? 'on the server with ffmpeg' : 'in your browser with ffmpeg.wasm'} (stream copy, no re-encoding).` +
        (!SERVER && hls.estimate > MUX_LIMIT ? ' This stream is large; if the remux runs out of memory, choose "Original streams".' : '')
      : hls.audioMedia
      ? `Audio is a separate track in this stream, so you get two files. Combine them with: ffmpeg -i "${hls.plan.outputs[0].name}" -i "${hls.plan.outputs[1].name}" -c copy "${hls.plan.outputs[0].name.replace(EXT, '')}.joined.mp4"`
      : hls.container === 'ts' ? 'Segments are MPEG-TS and are joined into one .ts file. VLC, mpv and most TVs play it directly.' : '';
    $('hls-note').classList.toggle('hidden', !$('hls-note').textContent);
    return;
  }
  const pieceChip = info.size == null ? chip('size unknown (hidden by CORS)', 'warn')
    : chip(`${preview.length} piece${preview.length > 1 ? 's' : ''}${preview.length > 1 ? ' × ' + fmtBytes(preview[0].size) : ''}`);
  $('meta').innerHTML = [
    chip(fmtBytes(info.size)), chip(info.type.split(';')[0]),
    info.ranges ? chip(`parallel ranges · size via ${info.sizeSource}`, 'good') : chip('no range support: 1 connection', 'warn'),
    pieceChip, conns,
  ].join('');
  $('hls-note').classList.add('hidden');
}

function showJob({ attached = false } = {}) {
  dl?.close?.();
  dl = null; history = []; retries = 0; lanes = [];
  $('log').textContent = '';
  $('lanes').innerHTML = '';
  if (!hls) $('saveas').value = info.name;
  $('quality').classList.toggle('hidden', !hls);
  $('variant-row').classList.toggle('hidden', !hls?.master);
  if (!hls?.master) $('audio-row').classList.add('hidden');
  $('variant').disabled = $('audio').disabled = $('saveas').disabled = $('outmode').disabled = $('subdir').disabled = false;
  if (attached) { preview = []; renderMeta(); } else rebuildPreview();
  const want = clamp($('conns').value, 1, 32, 8), eff = effectiveConns();
  if (eff < want) log(`Using ${eff} connections: ${info.protocol ? info.protocol + ' host' : 'this host does not reveal HTTP/2 support'}, and browsers send at most 6 requests at a time to an HTTP/1.1 host.`);
  $('job').classList.remove('hidden');
  $('hint').classList.add('hidden');
  $('start').classList.remove('hidden');
  $('start').textContent = SERVER ? 'Start on server' : supportsDisk() ? 'Choose folder & start' : 'Start';
  $('saveas-btn').classList.toggle('hidden', !!SERVER || !supportsSaveAs());
  $('subdir-wrap').classList.toggle('hidden', !SERVER);
  $('pause').classList.add('hidden'); $('cancel').classList.add('hidden');
  $('where').textContent = SERVER ? `Saves to ${SERVER.root} on the server.` : supportsDisk() ? '' :
    'This browser cannot write to a folder you pick. Parts stay in browser storage and the merged file is downloaded at the end.';
  $('job').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ------------------------------------------------------------ run
$('start').onclick = () => begin(false);
$('saveas-btn').onclick = () => begin(true);

async function begin(saveAs) {
  if (dl && (dl.status === 'paused' || dl.status === 'error')) { dl.keepParts = $('keep').checked; return run(); }
  const muxing = hls && $('outmode').value === 'mp4';
  if (muxing && muxProblem()) { notice(muxProblem()); return; }
  if (saveAs && hls?.audioMedia && !muxing) { notice('"Save as…" writes a single file, but this stream has separate audio. Choose MP4 output or use "Choose folder & start".'); return; }
  if (hls) rebuildHlsPlan();
  const name = finalName();
  if (SERVER) return beginOnServer(name, muxing);
  let storage; // must happen inside this click: the pickers need a user gesture
  try { storage = saveAs ? await SaveAsStorage.create(name) : await createStorage(name); }
  catch (e) { if (e.name !== 'AbortError') log(`Storage error: ${e.message}`); return; }
  $('where').textContent = `Parts folder: ${storage.label}`;
  if (!hls) info.name = storage.finalName ?? name;
  dl = new Downloader({
    req, info, storage, plan: hls ? hls.plan : null,
    connections: effectiveConns(),
    pieceSize: chosenPieceSize(),
    retries: clamp($('retries').value, 0, 20, 5),
    onLog: log,
  });
  dl.keepParts = $('keep').checked;
  if (muxing) {
    const inputs = [`video.${hls.container}`, `audio.${hls.audioContainer}`];
    dl.finalize = async (blobs, _outs, progress) => {
      const data = await muxToMp4(blobs.map((blob, i) => ({ name: inputs[i], blob })), { onProgress: progress, onLog: log });
      return storage.writeFinal(name, data);
    };
    loadFfmpeg(log).catch((e) => log(`ffmpeg.wasm failed to load: ${e.message}`)); // fetch while downloading
  }
  $('variant').disabled = $('audio').disabled = $('saveas').disabled = $('outmode').disabled = true;
  $('saveas-btn').classList.add('hidden');
  buildLanes(dl.connections);
  history = []; retries = 0; lastConnBytes = new Array(dl.connections).fill(0); connSpeed = new Array(dl.connections).fill(0);
  $('cancel').classList.remove('hidden');
  run();
}

async function beginOnServer(name, muxing) {
  const connections = effectiveConns();
  const spec = {
    req, kind: hls ? 'hls' : 'file', name, subdir: $('subdir').value.trim(), connections,
    pieceSize: chosenPieceSize(), retries: clamp($('retries').value, 0, 20, 5), keepParts: $('keep').checked,
    info: hls ? null : info,
    hls: hls ? { videoUrl: hls.videoUri, audioUrl: hls.audioMedia ? hls.audioUri : null,
      containers: [hls.container, hls.audioContainer], outmode: muxing ? 'mp4' : 'raw' } : null,
    display: displayModel(),
  };
  let r;
  try { r = await api('jobs', spec); } catch (e) { notice(`Server refused the job: ${e.message}`); return; }
  $('saveas').value = r.name;
  attachRemote(r.id, connections);
  refreshJobs();
  run();
}

/** What the job card needs to redraw an existing server job (stored with the job). */
function displayModel() {
  if (!hls) return { info, connections: effectiveConns(), outmode: null };
  return {
    info, connections: effectiveConns(), outmode: $('outmode').value,
    hls: { segs: hls.media.segments.length, audioSegs: hls.audioMedia?.segments.length ?? 0, height: hls.variant?.height ?? 0,
      duration: hls.media.duration, encrypted: !!hls.media.encrypted, container: hls.container, audioContainer: hls.audioContainer,
      probe: hls.probe, estimate: hls.estimate, outputs: hls.plan.outputs.map((o) => o.name) },
  };
}

function attachRemote(id, connections) {
  dl = new RemoteJob(id, { connections, onLog: log }).connect();
  $('variant').disabled = $('audio').disabled = $('saveas').disabled = $('outmode').disabled = $('subdir').disabled = true;
  buildLanes(connections);
  history = []; retries = 0; lastConnBytes = new Array(connections).fill(0); connSpeed = new Array(connections).fill(0);
  $('cancel').classList.remove('hidden');
}

/** Open an existing server job (from the jobs list) in the job card. */
async function openServerJob(id) {
  const j = await api(`jobs/${id}`);
  const d = j.display;
  info = d?.info ?? { name: j.name, size: j.total, type: '', ranges: true, protocol: 'server' };
  req = null;
  hls = d?.hls ? {
    master: null, attached: true, media: { segments: { length: d.hls.segs }, duration: d.hls.duration, encrypted: d.hls.encrypted },
    audioMedia: d.hls.audioSegs ? { segments: { length: d.hls.audioSegs } } : null, variant: { height: d.hls.height },
    container: d.hls.container, audioContainer: d.hls.audioContainer, probe: d.hls.probe, estimate: d.hls.estimate,
    plan: { outputs: d.hls.outputs.map((name) => ({ name })) },
  } : null;
  if (d?.outmode) $('outmode').value = d.outmode;
  notice('');
  showJob({ attached: true });
  $('saveas').value = j.name; $('subdir').value = j.dir;
  if (hls) showProbe();
  attachRemote(id, d?.connections ?? 8);
  if (['queued', 'building', 'downloading'].includes(j.status)) run();
  else {
    $('start').classList.toggle('hidden', !['paused', 'error'].includes(j.status));
    $('start').textContent = j.status === 'error' ? 'Retry' : 'Resume';
    $('cancel').classList.toggle('hidden', !['paused', 'error'].includes(j.status));
    if (j.status === 'done') showServerDone(j);
    if (j.error) notice(j.error);
    else if (j.note) notice(j.note, 'info');
  }
}

function fileLinks(dir, files) {
  return files.map((f) => {
    const relPath = dir ? `${dir}/${f}` : f;
    return `<a href="files/${relPath.split('/').map(encodeURIComponent).join('/')}">${esc(f)}</a>`;
  }).join(' · ');
}

function showServerDone(j) {
  $('where').innerHTML = `Saved on the server in <code>${esc(SERVER.root)}${j.dir ? '/' + esc(j.dir) : ''}</code>. Download to this computer: ${fileLinks(j.dir, j.files)}`;
}

function run() {
  $('start').classList.add('hidden'); $('pause').classList.remove('hidden');
  dl.start().then(() => {
    $('pause').classList.add('hidden');
    if (dl.status === 'paused' || dl.status === 'error') {
      if (dl.status === 'error') { log(dl.error); notice(dl.error); dl.status = 'paused'; }
      $('start').classList.remove('hidden');
      $('start').textContent = dl.error ? 'Retry' : 'Resume';
    } else if (dl.status === 'done') {
      $('cancel').classList.add('hidden');
      if (SERVER) { showServerDone({ dir: $('subdir').value.trim(), files: dl.files }); dl.savedTo = dl.files.join(' and '); refreshJobs(); }
      else $('where').textContent = `Saved to ${dl.savedTo}`;
      const st = dl.stats(dl.tEnd);
      notice(`Done in ${fmtTime(st.wall / 1000)}. Average ${fmtBytes(st.avg)}/s, top ${fmtBytes(dl.peak)}/s, ` +
        `about ${st.speedup.toFixed(1)}× faster than one connection. Saved to ${dl.savedTo}`, 'info');
    }
  });
}

$('pause').onclick = () => dl?.pause();
$('cancel').onclick = async () => {
  if (!dl || !confirm('Cancel and delete the downloaded parts?')) return;
  await dl.cancel();
  notice('');
  if (SERVER) { refreshJobs(); if (!req) { dl = null; $('job').classList.add('hidden'); return; } }
  showJob();
};

// ------------------------------------------------------------ server jobs list
let jobsTimer = null;
async function refreshJobs() {
  if (!SERVER) return;
  clearTimeout(jobsTimer);
  try {
    const list = await api('jobs');
    $('jobs').classList.toggle('hidden', !list.length);
    $('jobs-list').innerHTML = list.map((j) => {
      const pct = j.total ? Math.min(100, (j.downloaded / j.total) * 100) : j.status === 'done' ? 100 : 0;
      const running = ['queued', 'building', 'downloading'].includes(j.status);
      return `<div class="job-row ${esc(j.status)}" data-id="${esc(j.id)}">
        <div class="jr-main"><b>${esc(j.name)}</b><span class="muted">${j.dir ? esc(j.dir) + ' · ' : ''}${new Date(j.createdAt).toLocaleString()}</span></div>
        <div class="jr-bar"><div style="width:${pct.toFixed(1)}%"></div></div>
        <span class="jr-status">${esc(j.status)}${running && j.speed ? ' · ' + fmtBytes(j.speed) + '/s' : ''}${j.total ? ' · ' + pct.toFixed(0) + '%' : ''}</span>
        <span class="jr-actions">${j.status === 'done' ? fileLinks(j.dir, j.files) : ''}
          <button data-act="open">Open</button>${running ? '' : '<button data-act="remove" title="Remove from the list (files are kept)">✕</button>'}</span>
      </div>`;
    }).join('');
  } catch (e) { log(`Could not list jobs: ${e.message}`); }
  jobsTimer = setTimeout(refreshJobs, 2000);
}
$('jobs-list').onclick = async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const id = b.closest('.job-row').dataset.id;
  if (b.dataset.act === 'open') { await openServerJob(id); $('job').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  else if (b.dataset.act === 'remove') { await api(`jobs/${id}`, undefined, 'DELETE').catch((e) => notice(e.message)); refreshJobs(); }
};

detectServer().then((s) => {
  SERVER = s;
  if (!s) return;
  document.body.classList.add('server-mode');
  $('tagline').textContent = 'Parallel, segmented downloads running on your server.';
  $('footer-note').textContent = 'Downloads run on the server, so cross-origin (CORS) limits and blocked headers do not apply.';
  $('mode-note').textContent = `Running on your server (${s.version}). Downloads continue when this page is closed and are saved to ${s.root}.`;
  $('mode-note').classList.remove('hidden');
  refreshJobs();
});

// ------------------------------------------------------------ view tabs + tooltip
document.querySelectorAll('.tab').forEach((b) => {
  b.onclick = () => {
    view = b.dataset.view;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  };
});

const viz = $('viz'), tip = $('tip');
viz.addEventListener('mousemove', (ev) => {
  const r = viz.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let html = '';
  if (view === 'grid') {
    const hit = hitGrid(x, y, dl?.pieces ?? preview);
    if (hit && hls) {
      const p = hit.list[0];
      const names = ['pending', 'downloading', 'done', 'retrying', 'waiting for server'];
      const size = p.size ?? p.expect;
      html = `<b>${p.kind === 'init' ? 'Init segment' : 'Segment ' + (p.i + 1)}</b>${p.duration ? ` · ${p.duration.toFixed(1)}s of media` : ''}<br>${names[p.state]}` +
        (p.state === PIECE.ACTIVE || p.state === PIECE.CONNECTING ? ` · conn #${p.conn + 1}` : '') +
        (size ? ` · ${p.state === PIECE.ACTIVE ? fmtBytes(p.got) + ' / ' : ''}${fmtBytes(size)}` : '');
    } else if (hit) {
      const names = ['pending', 'downloading', 'done', 'retrying', 'waiting for server'];
      html = `<b>${fmtBytes(hit.cs)} – ${hit.ce != null ? fmtBytes(hit.ce) : '?'}</b>` + hit.list.map((p) =>
        `<br>piece ${p.i + 1}${p.from != null ? ` (split from ${p.from + 1})` : ''} · ${names[p.state]}` +
        (p.state === PIECE.ACTIVE || p.state === PIECE.CONNECTING ? ` · conn #${p.conn + 1}` : '') +
        (p.state === PIECE.ACTIVE && p.size ? ` · ${Math.round((p.got / p.size) * 100)}%` : '')).join('');
    }
  } else {
    const e = hitTimeline(x, y);
    if (e) {
      const dur = ((e.t1 ?? performance.now()) - e.t0) / 1000;
      const wait = e.tData != null ? (e.tData - e.t0) / 1000 : null;
      html = `<b>${hls ? 'Segment' : 'Piece'} ${e.i + 1}</b> · conn #${e.conn + 1}<br>${dur.toFixed(2)}s · ${e.t1 == null ? (e.tData == null ? 'waiting for server' : 'in progress') : e.ok ? 'ok' : 'failed'}` +
        (wait != null ? `<br>first byte after ${wait.toFixed(2)}s` : '');
    }
  }
  tip.classList.toggle('hidden', !html);
  if (html) {
    tip.innerHTML = html;
    tip.style.left = `${Math.min(x + 14, r.width - tip.offsetWidth - 4)}px`;
    tip.style.top = `${y + 14}px`;
  }
});
viz.addEventListener('mouseleave', () => tip.classList.add('hidden'));

// ------------------------------------------------------------ connection lanes
function buildLanes(n) {
  $('lanes').innerHTML = '';
  lanes = Array.from({ length: n }, (_, c) => {
    const el = document.createElement('div');
    el.className = 'lane idle';
    el.innerHTML = `<span class="dot" style="background:hsl(${hue(c)} 90% 60%)"></span><span class="name">#${c + 1} · idle</span><span class="spd">–</span><div class="track"><div style="background:hsl(${hue(c)} 90% 60%)"></div></div>`;
    $('lanes').append(el);
    return { el, name: el.children[1], spd: el.children[2], bar: el.querySelector('.track div') };
  });
}

function updateLanes() {
  if (!dl) return;
  const act = new Map();
  let waiting = 0, receiving = 0;
  for (const p of dl.pieces) if (p.state === PIECE.ACTIVE || p.state === PIECE.CONNECTING) act.set(p.conn, p);
  // Only count a wait as "stuck" after 5s; a short wait for the first byte is normal latency.
  const openSince = new Map();
  for (const e of dl.timeline) if (e.t1 == null && e.tData == null) openSince.set(e.conn, e.t0);
  const now = performance.now();
  lanes.forEach((l, c) => {
    const p = act.get(c);
    const wait = p?.state === PIECE.CONNECTING;
    if (wait && now - (openSince.get(c) ?? now) > 5000) waiting++; else if (p && !wait) receiving++;
    l.el.classList.toggle('idle', !p);
    l.el.classList.toggle('wait', !!wait);
    l.name.textContent = !p ? `#${c + 1} · idle` : `#${c + 1} · ${hls ? 'segment' : 'piece'} ${p.i + 1}${wait ? ' · waiting for server' : ''}`;
    l.spd.textContent = p && !wait && connSpeed[c] ? `${fmtBytes(connSpeed[c])}/s` : '–';
    const sz = p?.size ?? p?.expect;
    l.bar.style.width = p && sz ? `${Math.min(100, (p.got / sz) * 100)}%` : '0%';
  });
  // Many requests sent but few receiving: browser queueing (HTTP/1.1 allows ~6 per host) or a throttling server.
  const show = waiting >= 2 && dl.status === 'downloading';
  $('hint').classList.toggle('hidden', !show);
  if (show) $('hint').textContent = `${receiving} connection${receiving === 1 ? ' is' : 's are'} receiving data and ${waiting} ${waiting === 1 ? 'is' : 'are'} waiting for the server to start sending. This server appears to limit how many connections it serves at once; the waiting ones start as others finish.`;
}

// ------------------------------------------------------------ render loop
function setText(id, v) { const el = $(id); if (el.textContent !== v) el.textContent = v; }

function frame(t) {
  requestAnimationFrame(frame);
  if (!info || $('job').classList.contains('hidden')) return;
  const pieces = dl ? dl.pieces : preview;
  const total = info.size ?? (hls ? hlsEstimate(pieces) : null);
  const approx = info.size == null && total != null;

  if (dl && t - lastSample > 500) {
    const dt = (t - lastSample) / 1000; lastSample = t;
    dl.connBytes.forEach((b, c) => { connSpeed[c] = (b - lastConnBytes[c]) / dt; lastConnBytes[c] = b; });
    if (dl.status === 'downloading') { history.push(dl.speed()); if (history.length > 120) history.shift(); }
    retries = dl.timeline.reduce((n, e) => n + (e.t1 != null && !e.ok ? 1 : 0), 0);
    updateLanes();
  }

  const downloaded = dl ? dl.downloaded : 0;
  const speed = dl && dl.status === 'downloading' ? dl.speed() : 0;
  let pct = total ? Math.min(100, (downloaded / total) * 100) : 0;
  let status = dl ? dl.status : 'ready';
  if (dl?.status === 'merging') { pct = 100; status = dl.merge.label ? `${dl.merge.label} ${dl.merge.done}%` : `merging ${dl.merge.done}/${dl.merge.total}`; }
  if (dl?.status === 'done') pct = 100;

  $('ring').style.strokeDashoffset = String(100 - pct);
  if (hls && dl?.status === 'downloading') pct = Math.min(99.9, pct);
  setText('pct', total ? `${pct.toFixed(pct === 100 ? 0 : 1)}%` : fmtBytes(downloaded));
  setText('s-status', status);
  setText('s-speed', dl ? `${fmtBytes(speed)}/s` : '–');
  setText('s-done', dl ? `${fmtBytes(downloaded)}${total ? (approx ? ' / ≈ ' : ' / ') + fmtBytes(total) : ''}` : '–');
  setText('s-eta', dl && total && speed > 0 ? fmtTime(Math.max(0, total - downloaded) / speed) : '–');
  setText('s-pieces', `${dl ? dl.doneCount : 0} / ${pieces.length}`);
  const t0 = dl?.timeline[0]?.t0;
  setText('s-elapsed', t0 != null ? fmtTime(((dl.status === 'downloading' || dl.status === 'merging' ? performance.now() : dl.tEnd ?? performance.now()) - t0) / 1000) : '–');
  setText('s-retries', dl?.splits ? `${retries} · ${dl.splits} splits` : String(retries));
  if (dl?.status === 'downloading') dl.peak = Math.max(dl.peak ?? 0, speed);
  setText('peak', dl?.peak ? `top ${fmtBytes(dl.peak)}/s` : '');
  setText('s-top', dl?.peak ? `${fmtBytes(dl.peak)}/s` : '–');
  if (dl && t - lastStats > 500) {
    lastStats = t;
    const st = dl.stats(dl.status === 'downloading' ? performance.now() : dl.tEnd ?? performance.now());
    setText('s-avg', st.avg ? `${fmtBytes(st.avg)}/s` : '–');
    setText('s-speedup', st.single > 1000 ? `${st.speedup.toFixed(1)}×` : '–');
    $('speedup-tile').title = st.requests ? `One connection would make the same ${st.requests} requests one after another: ` +
      `${fmtTime(st.recv / 1000)} of transfer plus ${st.requests} × ${Math.round(st.latency)} ms first-byte delay ≈ ${fmtTime(st.single / 1000)}. ` +
      `With ${dl.connections} connections it took ${fmtTime(st.wall / 1000)}.` : '';
  } else if (!dl) { setText('s-avg', '–'); setText('s-speedup', '–'); }

  if (view === 'grid') drawGrid(viz, pieces, dl ? dl.sorted() : preview, dl ? dl.cellSize : preview[0]?.size, hls ? null : total, t);
  else drawTimeline(viz, dl, t);
  drawStrip($('strip'), pieces, hls ? null : total, t);
  drawSpark($('spark'), history, fmtBytes);
}
requestAnimationFrame(frame);

/** HLS sizes are unknown up front: scale bytes per media-second of finished segments, else the playlist bitrate. */
function hlsEstimate(pieces) {
  let bytes = 0, dur = 0, total = 0, fixed = 0;
  for (const p of pieces) {
    total += p.duration;
    if (p.state === PIECE.DONE) { if (p.duration) { bytes += p.size; dur += p.duration; } else fixed += p.size; }
  }
  if (dur > 0 && dur >= total * 0.02) return fixed + (bytes / dur) * total;
  return hls.estimate;
}
